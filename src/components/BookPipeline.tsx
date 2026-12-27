import { useEffect, useState } from 'react'
import { AlertTriangle, Check, ChevronRight, Pause } from 'lucide-react'
import { useActivity } from '../activity-context'
import { api, reportError, userMessage } from '../api'
import { BookPaused, proseQueue, writeBook, type BookRecovery, type RecoveryAction } from '../full-book'
import { useProject } from '../project-context'
import type { StoryBeat, StoryOutline, Volume } from '../types'
import type { OutlineChapter } from './OutlineTree'
import { Button, Input, LoadingState, Modal } from './ui'

type Pending = {
  recovery: BookRecovery
  remaining: { id: string; revision: number }[]
  fast: boolean
  autoRepair: boolean
  saved: number
  flagged: number
}

const verdicts = { match: '通过', clue_too_weak: '线索过弱', spoiled: '过早揭示', confused: '因果不清', goal_conflict: '目标冲突' }
function Diagnostics({ report }: { report: BookRecovery['reports'][number] }) {
  const { comparison, readerState, guard } = report
  return <div className="recovery-report">
    {comparison && <p><strong>裁决 · {verdicts[comparison.verdict] || comparison.verdict}</strong>
      {comparison.arbiterClass && <small> {comparison.arbiterClass}</small>}　{comparison.summary}</p>}
    {comparison?.rationale && comparison.rationale !== comparison.summary && <p>{comparison.rationale}</p>}
    {readerState && <p><strong>盲测读者</strong>　{readerState.naturalReaction || readerState.summary}</p>}
    {comparison?.rewriteGuidance && <p><strong>修订建议</strong>　{comparison.rewriteGuidance}</p>}
    {guard.issues?.map((issue,i) => <p key={i}><strong>{issue.severity === 'hard' ? '硬性检查' : '规则提示'}</strong>　{issue.message} {issue.excerpt}</p>)}
  </div>
}

function RecoveryCard({ pending, act, disabled }: {
  pending: Pending; act: (action: RecoveryAction, hint?: string) => Promise<void>; disabled: boolean
}) {
  const [hint,setHint] = useState('')
  const { recovery: r, saved, remaining } = pending
  const last = r.reports.at(-1)
  return <section className="book-recovery" aria-label="本章恢复">
    <header><h3>《{r.chapter.title}》已暂停</h3><span>已保存 {saved} 章 · 后续 {remaining.length - 1} 章</span></header>
    <p role="alert">{r.reason} {r.error}</p>
    {last && <Diagnostics report={last}/>}
    {r.repairs.map((summary,i) => <p key={i}><strong>第 {i + 1} 次提纲修复</strong>　{summary}</p>)}
    {r.reports.length > 1 && <details><summary>查看此前检查（{r.reports.length - 1} 次）</summary>
      {r.reports.slice(0,-1).map((report,i) => <Diagnostics key={i} report={report}/>)}</details>}
    {r.best && <details><summary>已保留草稿 · {r.best.prose.replace(/\s/g,'').length} 字</summary>
      <pre>{r.best.prose}</pre></details>}
    <Input aria-label="修复意见" placeholder="补充你的修复意见，可选…" value={hint} maxLength={1000} onChange={e => setHint(e.target.value)}/>
    <div className="button-row">
      <Button disabled={disabled} onClick={() => act('retry',hint.trim() || undefined)}>🔧 再次 AI 自动修复提纲并重写本章</Button>
      <Button disabled={disabled || !r.best} variant="secondary" onClick={() => act('continue')}>⚠️ 暂存当前草稿并标记待审，继续下一章</Button>
      <Button disabled={disabled} variant="ghost" onClick={() => act('studio')}>✍️ 去写作台手动精修本章</Button>
    </div>
    <small>暂存或前往写作台会将保留的草稿写入本章，原稿可从历史版本恢复。待审稿可能含有未解决的情节或保密问题。</small>
  </section>
}


export function BookPipeline({ outlines, volumes, chapters, disabled, setRunning, onSaved, refresh, openStudio }: {
  openStudio: (chapterId: string) => void
  outlines: StoryOutline[]
  volumes: Volume[]
  chapters: OutlineChapter[]
  disabled: boolean
  setRunning: (value: boolean) => void
  onSaved: (chapter: OutlineChapter, words: number) => void
  refresh: () => Promise<void>
}) {
  const { project, projectId, reloadProjects } = useProject()
  const activity = useActivity()
  useEffect(() => activity.pause, [activity.pause])
  const [open, setOpen] = useState(false)
  const [snapshot, setSnapshot] = useState<OutlineChapter[]>()
  const [scope, setScope] = useState<'empty' | 'all'>('empty')
  const [fast, setFast] = useState(true)
  const [autoRepair,setAutoRepair] = useState(true)
  const cacheKey = 'novelweaver.book-recovery.' + projectId
  const [pending,setPending] = useState<Pending | undefined>(() => {
    try { return JSON.parse(localStorage.getItem(cacheKey) || 'null') || undefined }
    catch { return undefined }
  })
  const [progress, setProgress] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const queue = proseQueue(snapshot ?? [], scope)
  const policy = project?.planningPolicy
  const planned = policy ? policy.plannedVolumes * policy.plannedChaptersPerVolume : 0
  const total = Math.max(planned, chapters.length)
  const current = outlines.find(o => o.status === 'current' && o.content.trim())
  const stages = [
    { label: '全书大纲', count: Number(!!current), total: 1, detail: current ? `当前版本 v${current.version}` : '待建立' },
    { label: '分卷细纲', count: volumes.filter(v => v.summary?.trim()).length, total: Math.max(volumes.length, policy?.plannedVolumes ?? 0), unit: '卷' },
    { label: '逐章细纲', count: chapters.filter(c => c.detailed_outline?.trim()).length, total, unit: '章' },
    { label: '正文成稿', count: chapters.filter(c => c.word_count > 0).length, total, unit: '章' },
  ]
  const confirm = async () => {
    setOpen(true)
    setScope('empty')
    setFast(true)
    setAutoRepair(true)
    setSnapshot(undefined)
    setError('')
    try { setSnapshot(await api<OutlineChapter[]>(`/api/projects/${projectId}/chapters?view=outline`)) }
    catch (caught) { setError(userMessage(caught)) }
  }
  const start = (action?: RecoveryAction, userHint?: string) => activity.run(async ({ signal }) => {
    if (!pending && !queue.length) return
    setOpen(false)
    setRunning(true)
    setNotice('')
    setError('')
    setProgress('正在读取章节与节拍…')
    let saved = pending?.saved ?? 0, flagged = pending?.flagged ?? 0
    let index = 0
    let batch = queue
    const skipReader = pending?.fast ?? fast
    const automatic = pending?.autoRepair ?? autoRepair
    const notes: string[] = []
    function checkpoint(recovery: BookRecovery) {
      const remaining = batch.slice(index).map(({ id,revision }) => ({ id,revision }))
      const next = { recovery, saved, flagged, remaining, fast: skipReader, autoRepair: automatic }
      setPending(next)
      try { localStorage.setItem(cacheKey,JSON.stringify(next)) }
      catch { setError('浏览器空间不足，已将草稿保留在本页。请在刷新前处理。') }
    }
    function clearCheckpoint() {
      setPending(undefined)
      try { localStorage.removeItem(cacheKey) } catch { /* storage disabled */ }
    }
    try {
      if (pending) {
        const current = await api<OutlineChapter[]>('/api/projects/' + projectId + '/chapters?view=outline',{ signal })
        const byId = new Map(current.map(c => [c.id,c]))
        // Keep the original queue order and version bounds across navigation/reload.
        batch = pending.remaining.flatMap(({ id,revision }) => {
          const chapter = byId.get(id)
          return chapter ? [{ ...chapter,revision }] : []
        })
        const original = pending.recovery.chapter
        const currentChapter = byId.get(original.id)
        if (!currentChapter) throw new Error('章节已移除，保留的草稿可展开复制。')
        if (action === 'studio' && currentChapter.revision !== original.revision && pending.recovery.best) {
          // Do not replace a concurrent edit. Offer the failed draft in the
          // studio using the existing local-draft recovery mechanism.
          const key = 'novelweaver.draft.' + original.id
          if (localStorage.getItem(key)) throw new Error('写作台已有未保存的修改，请先处理本地草稿。')
          localStorage.setItem(key,JSON.stringify({ content: pending.recovery.best.prose, status: 'needs_review', savedAt: new Date().toISOString() }))
          clearCheckpoint()
          openStudio(original.id)
          return
        }
      }
      const { beats } = await api<{ beats: StoryBeat[] }>('/api/projects/' + projectId + '/beats', { signal })
      await writeBook({ projectId, formatType: project?.format_type, queue: batch, beats, skipReader, signal, autoRepair: automatic,
        resume: pending && action ? { recovery: pending.recovery,action,userHint } : undefined,
        onProgress: setProgress, onCheckpoint: checkpoint,
        onRepair(chapter,summary) { notes.push('《' + chapter.title + '》' + summary) },
        onStart(chapter, i) {
          index = i
          setProgress('正在生成第 ' + (i + 1) + ' / ' + batch.length + ' 章 · 《' + chapter.title + '》')
        },
        onSaved(chapter, words, review) {
          saved++
          if (review) flagged++
          clearCheckpoint()
          onSaved(chapter,words)
        },
      })
      if (action === 'studio' && pending) {
        clearCheckpoint()
        openStudio(pending.recovery.chapter.id)
      } else setNotice('本次已生成并保存 ' + saved + ' 章正文，可前往写作台审阅。' +
        (flagged ? '其中 ' + flagged + ' 章待审。' : '') +
        (notes.length ? '已修复 ' + notes.length + ' 章。' + notes.slice(-2).join(' ') : ''))
    } catch (caught) {
      if (caught instanceof BookPaused) checkpoint(caught.recovery)
      else if (signal.aborted) setNotice('已暂停，已保存 ' + saved + ' 章。未完成的章节保留原稿。')
      else setError(userMessage(caught))
    } finally {
      await Promise.all([refresh(), reloadProjects()]).catch(reportError)
      setProgress('')
      setRunning(false)
    }
  })

  return <section className="book-pipeline surface" aria-label="全书创作进度">
    <div className="pipeline-row">
      <ol>{stages.map(({ label, count, total, unit, detail }, i) => {
        const done = total > 0 && count === total
        return <li key={label} className={done ? 'complete' : ''}>
          <b>{done ? <Check size={16} /> : i + 1}</b>
          <div><strong>{label}</strong><small>{detail || `${count} / ${total} ${unit}`}</small>
            <progress aria-label={label + '完成进度'} max={total || 1} value={count} /></div>
          {i < 3 && <ChevronRight size={15} />}
        </li>
      })}</ol>
      {progress ? <Button variant="secondary" onClick={activity.pause}><Pause size={15} />暂停（保留已完成章节）</Button>
        : !pending && <Button onClick={confirm} disabled={disabled}>一键生成全书正文</Button>}
    </div>
    {pending && !progress && <RecoveryCard key={pending.recovery.chapter.id} pending={pending} act={start} disabled={disabled} />}
    {progress && <LoadingState label={progress} />}
    {!open && (notice || error) && <div className={error ? 'form-error' : 'creation-notice'} role={error ? 'alert' : 'status'}>
      {error || notice}<Button variant="ghost" onClick={() => { setNotice(''); setError('') }}>关闭</Button></div>}
    {open && <Modal title="一键生成全书正文" onClose={() => setOpen(false)} footer={<>
      <Button variant="ghost" onClick={() => setOpen(false)}>取消</Button>
      {error ? <Button onClick={confirm}>重新读取</Button> :
        <Button disabled={!queue.length} onClick={() => start()}>确认生成 {queue.length} 章</Button>}
    </>}>
      <div className="book-confirm">
        <div className="token-warning"><AlertTriangle size={19} /><p>一键生成全书正文将按章节依次调用大模型，可能会消耗较多 Token 并需要较长时间。建议先确认逐章细纲无误后再启动。</p></div>
        {error ? <p className="form-error" role="alert">{error}</p> : !snapshot ? <LoadingState label="正在核对章节数" /> : <>
          {snapshot.length < planned && <p className="budget-warning">当前目录只有 {snapshot.length} 章，距离规划的 {planned} 章还差 {planned - snapshot.length} 章。本次仅写已有章节。要覆盖目标篇幅，请先拆分全书至逐章细纲。</p>}
          <fieldset><legend>生成范围</legend>
            <label><input type="radio" name="scope" checked={scope === 'empty'} onChange={() => setScope('empty')} />仅生成空白章节（推荐，不覆盖已有正文）</label>
            <label><input type="radio" name="scope" checked={scope === 'all'} onChange={() => setScope('all')} />重新生成全部章节</label>
          </fieldset>
          <fieldset><legend>生成模式</legend>
            <label><input type="radio" name="mode" checked={fast} onChange={() => setFast(true)} />极速模式（跳过盲测读者，速度更快、省 Token）</label>
            <label><input type="radio" name="mode" checked={!fast} onChange={() => setFast(false)} />双视角完整模式（每章附带盲测读者检验）</label>
          </fieldset>
          <label><input type="checkbox" checked={autoRepair} onChange={e => setAutoRepair(e.target.checked)} />检查未通过时自动修复提纲与节拍并重写一次（额外消耗 Token，可从历史恢复）</label>
          <p role="status"><strong>本次生成 {queue.length} 章</strong>　全书共 {snapshot.length} 章<br />
            {!snapshot.length ? '请先创建章节或拆分逐章细纲。' : !queue.length ? '所有章节均已有正文。' :
              scope === 'all' ? '将逐章替换已有正文，原稿可从历史版本恢复。' : '逐章保存。切换页面不影响生成，刷新会停止后续章节。'}</p>
        </>}
      </div>
    </Modal>}
  </section>
}
