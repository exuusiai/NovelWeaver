import { useNavigate } from 'react-router-dom'
import { analysisPath, useActivities, useActivity, useJobActivity } from '../activity-context'
import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, CirclePause, CirclePlay, FlaskConical, Gauge, Loader2, RefreshCw, RotateCcw, SearchCheck, Sparkles } from 'lucide-react'
import { userMessage, api, post } from '../api'
import { useProject } from '../project-context'
import type { AnalysisJob, Chapter } from '../types'
import { Badge, Button, LoadingState } from '../components/ui'

interface QualityData {
  candidates: { entities: { name: string }[]; facts: { subject: string; value: string }[] }
  metrics: { chapters: number; analyzedCharacters: number; estimatedInputTokens: number; entities: number; evidenceCoverage: number; eventChapterCoverage: number; candidateCount: number; lowConfidenceCount: number; hallucinationRiskCount: number; truncationFailures: number; failedJobs: number; analyzed: boolean; staleChapterCount: number; staleChapters: Array<{ id: string; title: string }>; details: Record<string, unknown> }
  failedJobs: Array<{ id: string; message: string; error: string; status: string; stage: string }>
  audits: Array<{ id: string; pass_name: string; metrics: Record<string, number>; disagreements: Array<{ kind: string; label: string; detail: string }>; created_at: string }>
}

export function AnalysisCenter() {
  const { projectId } = useProject()
  const navigate = useNavigate()
  const [jobs, setJobs] = useState<AnalysisJob[]>([])
  const [quality, setQuality] = useState<QualityData | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [summarizing, setSummarizing] = useState(false)
  const [loadError, setLoadError] = useState('')
  const version = useRef(0)
  const load = async () => {
    const request = ++version.current
    try {
      const [jobRows, qualityData] = await Promise.all([api<AnalysisJob[]>(`/api/projects/${projectId}/analysis/jobs`), api<QualityData>(`/api/projects/${projectId}/analysis/quality`)])
      if (request !== version.current) return
      setLoadError(''); setJobs(jobRows); setQuality(qualityData)
    } catch (error) { if (request === version.current) setLoadError((error as Error).message) }
  }
  const watchers = useActivities().routes[analysisPath]?.running.length ?? 0
  const active = jobs.some(job => job.status === 'queued' || job.status === 'running')
  useEffect(() => { void load() }, [projectId, watchers])
  useEffect(() => {
    if (!active && !loadError) return
    let stopped = false
    let timer: number
    const poll = async () => {
      await load()
      if (!stopped) schedule()
    }
    const schedule = () => { timer = window.setTimeout(poll, loadError ? 4000 : 1400) }
    schedule()
    return () => { stopped = true; window.clearTimeout(timer) }
  }, [projectId, active, loadError])
  const start = async (incremental: boolean) => {
    setBusy(true); setNotice('')
    try {
      const job = await post<AnalysisJob | { upToDate: true; message: string }>(
        `/api/projects/${projectId}/analysis/jobs`, { incremental, replaceCandidates: !incremental })
      if ('upToDate' in job) setNotice(job.message)
      await load()
    } catch (error) { setNotice((error as Error).message) } finally { setBusy(false) }
  }
  const secondPass = async () => { setBusy(true); setNotice(''); try { await post(`/api/projects/${projectId}/analysis/second-pass`, {}); await load() } catch (error) { setNotice((error as Error).message) } finally { setBusy(false) } }
  const act = async (job: AnalysisJob, action: 'pause' | 'resume' | 'retry') => { setNotice(''); try { await post(`/api/analysis/jobs/${job.id}/${action}`, {}); await load() } catch (error) { setNotice((error as Error).message) } }
  const activity = useActivity()
  const rewriteSummaries = () => activity.run(async ({ signal }) => {
    setSummarizing(true); setNotice('')
    try {
      const chapters = (await api<Chapter[]>(`/api/projects/${projectId}/chapters`)).filter((chapter) => chapter.content.replace(/\s/g, '').length >= 40)
      if (!chapters.length) { setNotice('没有正文足够的章节需要重写摘要。'); return }
      let done = 0; let failed = 0; let failure = ''
      for (const chapter of chapters) {
        setNotice(`正在重写章节摘要 ${done + failed + 1}/${chapters.length}：《${chapter.title}》…`)
        try { await post(`/api/chapters/${chapter.id}/summary/rewrite`, { baseRevision: chapter.revision }, signal); done += 1 } catch (error) {
          signal.throwIfAborted()
          failed += 1; failure = (error as Error).message
          if ((error as { status?: number }).status === 409 && failure.includes('配置')) throw error
        }
      }
      setNotice(`摘要重写完成：成功 ${done} 章${failed ? `，失败 ${failed} 章，最近错误：${failure}` : ''}。章节记忆已同步更新。`)
    } catch (error) { setNotice(signal.aborted ? '已暂停，已完成的摘要已保留。' : `摘要重写中止：${(error as Error).message}`) }
    finally { setSummarizing(false) }
  })
  useJobActivity(busy || active)
  const latestAudit = quality?.audits[0]
  return <div className="analysis-page">
    <section className="analysis-hero"><div><span><FlaskConical size={24} /></span><div><h2>正文解析与抽取</h2><p>分批执行、断点控制、失败重试与独立质量复核。</p></div></div><div><Button variant="secondary" onClick={rewriteSummaries} disabled={summarizing}><Sparkles size={15} /> 重写章节摘要</Button><Button variant="secondary" onClick={secondPass} disabled={busy}><SearchCheck size={15} /> 独立二次分析</Button><Button variant="secondary" onClick={() => start(true)} disabled={busy || active}>增量解析</Button><Button onClick={() => start(false)} disabled={busy}>{busy ? <Loader2 className="spin" size={15} /> : <RefreshCw size={15} />} 开始完整分析</Button></div></section>
    {summarizing && <Button variant="secondary" onClick={activity.pause}>暂停并重新编辑</Button>}
    {loadError && <p role="alert">{loadError}<Button onClick={load}>重试读取</Button></p>}
    {notice && <p className="analysis-notice">{notice}</p>}
    {!loadError && active && <LoadingState label="后台任务正在推进；离开本页不会中断" />}
    <section className="quality-grid">
      <QualityCard icon={<Gauge />} value={`${quality?.metrics.evidenceCoverage ?? 0}%`} label="实体证据覆盖" detail={`${quality?.metrics.entities ?? 0} 个实体`} />
      <QualityCard icon={<CheckCircle2 />} value={`${quality?.metrics.eventChapterCoverage ?? 0}%`} label="事件章节关联" detail={`${quality?.metrics.chapters ?? 0} 个章节`} />
      <QualityCard icon={<AlertTriangle />} value={quality?.metrics.hallucinationRiskCount ?? 0} label="高幻觉风险" detail={`${quality?.metrics.candidateCount ?? 0} 个候选待审`} />
      <QualityCard icon={<RotateCcw />} value={quality?.metrics.failedJobs ?? 0} label="失败任务" detail={`${quality?.metrics.truncationFailures ?? 0} 次疑似输出截断`} />
      <QualityCard icon={<AlertTriangle />} warn={(quality?.metrics.staleChapterCount ?? 0) > 0} value={quality?.metrics.staleChapterCount ?? 0} label="正文已改待重析" detail={quality?.metrics.analyzed === false
        ? '尚未运行分析——配置模型后运行一次，才能建立人物与事件档案'
        : (quality?.metrics.staleChapters as Array<{ title: string }> | undefined)?.slice(0, 2).map((chapter) => chapter.title).join('、') || '全部章节分析结果与正文一致'} />
      <QualityCard icon={<FlaskConical />} value={(quality?.metrics.estimatedInputTokens ?? 0).toLocaleString()} label="估算输入 Token" detail="按中文字符近似，实际以服务商账单为准" />
    </section>
    {quality && <section className="surface analysis-queue">
      <div><Button variant="ghost" onClick={() => navigate('/bible')}>候选实体 · 前往百科</Button>
        <p>{quality.candidates.entities.map(e => e.name).join('、') || '暂无候选实体'}</p></div>
      <div><Button variant="ghost" onClick={() => navigate('/memory')}>候选事实 · 前往确认</Button>
        {quality.candidates.facts.length ? quality.candidates.facts.map((f, i) => <p key={i}>{f.subject} · {f.value}</p>) : <p>暂无候选事实</p>}</div>
    </section>}
    <div className="analysis-grid"><section className="surface job-list"><header><div><h3>分析任务</h3><p>最近 20 次执行记录</p></div><span>{jobs.length} 条</span></header>{jobs.map((job) => <article key={job.id}><div className="job-head"><div><Badge tone={job.status === 'completed' ? 'teal' : job.status === 'failed' || job.status === 'partial' ? 'red' : job.status === 'paused' ? 'amber' : 'blue'}>{statusLabel(job.status)}</Badge><strong>{job.incremental ? '增量解析' : job.replace_candidates === -1 ? '独立二次分析' : '文稿结构化分析'}</strong></div><time>{new Date(job.created_at).toLocaleString('zh-CN')}</time></div><div className="job-progress"><i style={{ width: `${job.progress}%` }} /></div><p>{job.error ? userMessage(job.error) : job.message}</p><footer><span>{job.progress}%{job.result?.failures?.length ? ` · ${job.result.failures.length} 个失败批次` : ''}</span><div>{['queued', 'running'].includes(job.status) && <Button variant="ghost" onClick={() => act(job, 'pause')}><CirclePause size={14} /> 暂停</Button>}{job.status === 'paused' && <Button variant="ghost" onClick={() => act(job, 'resume')}><CirclePlay size={14} /> 继续</Button>}{['failed', 'partial'].includes(job.status) && <Button variant="secondary" disabled={busy} onClick={() => act(job, 'retry')}><RotateCcw size={14} /> 重试失败章节</Button>}</div></footer></article>)}</section>
      <aside className="surface disagreement-panel"><header><div><h3>二次分析分歧</h3><p>不会自动写入正史</p></div>{latestAudit && <Badge tone="amber">{latestAudit.disagreements.length} 项</Badge>}</header>{latestAudit?.disagreements.length ? latestAudit.disagreements.map((item, index) => <article key={`${item.kind}-${item.label}-${index}`}><Badge>{item.kind === 'missing_entity' ? '遗漏实体' : '遗漏事件'}</Badge><strong>{item.label}</strong><p>{item.detail}</p></article>) : <div className="panel-empty"><SearchCheck size={24} /><p>运行独立二次分析后，在这里审阅与主分析不一致的内容。</p></div>}</aside></div>
  </div>
}

function QualityCard({ icon, value, label, detail, warn = false }: { icon: React.ReactNode; value: string | number; label: string; detail: string; warn?: boolean }) { return <article className={warn ? 'metric-warn' : ''}>{icon}<div><strong>{value}</strong><span>{label}</span><p>{detail}</p></div></article> }
function statusLabel(status: string) { return ({ queued: '排队中', running: '分析中', paused: '已暂停', partial: '部分完成', canceled: '已取消', completed: '已完成', failed: '失败' } as Record<string, string>)[status] || status }
