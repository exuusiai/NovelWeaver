import { useEffect, useState } from 'react'
import { ArrowUpRight, PenLine, SlidersHorizontal } from 'lucide-react'
import { longFormat, structureUnits } from '../../shared/formats'
import { planningPolicy, type PlanningPolicy } from '../../shared/planning'
import { api, patch, reportError } from '../api'
import { modes } from '../formats'
import { useProject } from '../project-context'
import type { Project, VolumeSummary } from '../types'
import { LiveBlueprint } from './LiveBlueprint'
import { PlanningFields } from './PlanningRules'
import { Badge, Button } from './ui'

type Detail = Project & { volumes: VolumeSummary[] }
type Draft = { name: string; premise: string; planningPolicy: PlanningPolicy }
type Props = {
  project: Project
  busy: boolean
  onSaving: (saving: boolean) => void
  onEnter: (project: Project, path: '/storyline' | '/write') => void
}

const number = (n: number) => n.toLocaleString('zh-CN')
const density = { low: '低', medium: '中', high: '高' }

export function ProjectReview({ project, busy, onSaving, onEnter }: Props) {
  const { reloadProjects } = useProject()
  const [detail, setDetail] = useState<Detail>()
  const [loadError, setLoadError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [draft, setDraft] = useState<Draft>()
  const [saveError, setSaveError] = useState('')
  const path = '/api/projects/' + project.id

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    api<Detail>(path + '?view=review', { signal, cache: 'no-store' })
      .then(data => { if (!signal.aborted) setDetail(data) })
      .catch(error => { if (!signal.aborted) setLoadError(error.message) })
    return () => controller.abort()
  }, [path, attempt])

  const book = detail ?? project
  const format = longFormat(book.format_type)
  const [part, unit] = structureUnits[format]
  const metrics = detail?.metrics
  const written = metrics?.characters ?? project.character_count ?? 0
  const chapters = metrics?.chapters ?? project.chapter_count ?? 0
  const policy = draft?.planningPolicy ?? book.planningPolicy ?? planningPolicy(book.word_goal)
  const goal = Math.min(100000000, Math.max(1, Math.floor(policy.wordGoal)))
  const progress = Math.min(100, written / goal * 100)
  const percent = progress > 0 && progress < 0.1 ? '<0.1%' : Number(progress.toFixed(1)) + '%'
  const loading = !detail && !loadError
  const count = (value?: number) => value !== undefined ? number(value)
    : loading ? <i className="review-skeleton" aria-label="读取中" /> : '—'
  const enter = (destination: '/storyline' | '/write') =>
    onEnter({ ...book, character_count: written, chapter_count: chapters }, destination)

  const save = async () => {
    if (!draft || !detail || busy) return
    const changes: Partial<Draft> = {}
    if (draft.name.trim() !== book.name) changes.name = draft.name.trim()
    if (draft.premise !== book.premise) changes.premise = draft.premise
    if (policy !== book.planningPolicy) changes.planningPolicy = policy
    if (!Object.keys(changes).length) {
      setDraft(undefined)
      return
    }
    onSaving(true)
    setSaveError('')
    try {
      const updated = await patch<Project>(path, changes)
      setDetail({ ...detail, ...updated })
      setDraft(undefined)
      await reloadProjects().catch(reportError)
    } catch (error) { setSaveError((error as Error).message) }
    finally { onSaving(false) }
  }

  return <>
    <form className="project-review" onSubmit={e => { e.preventDefault(); void save() }}>
      <header>
        <h1 id="launch-title">作品概览</h1>
        <Badge>{modes[format].label}</Badge>
        <Badge tone="teal">{book.status === 'completed' ? '已完结' : '创作中'}</Badge>
      </header>
      {draft ? <fieldset className="review-editor" disabled={busy}>
        <label>作品书名<input autoFocus className="input" required value={draft.name}
          onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
        <label>故事简介<textarea className="textarea" rows={3} value={draft.premise}
          onChange={e => setDraft({ ...draft, premise: e.target.value })} /></label>
        <PlanningFields format={format} value={policy} onChange={planningPolicy => setDraft({ ...draft, planningPolicy })} />
        {saveError && <p role="alert" className="form-error">{saveError}</p>}
      </fieldset> : <div className="review-body">
        <section className="review-intro">
          <h2>{book.name}</h2>
          {book.genre && <div>{book.genre.split(/[·、,，]/).map(tag => tag.trim()).filter(Boolean)
            .map((tag, i) => <span key={i}>{tag}</span>)}</div>}
          <p>{book.premise || '还没有填写故事简介。'}</p>
        </section>
        <section className="review-stats" aria-label="创作进度" aria-busy={loading}>
          <div><span>已写字数 / 目标总字数</span><b>{percent}</b></div>
          <strong>{number(written)}</strong> / {number(goal)} 字
          <progress aria-label="全书进度" value={written} max={goal} />
          <dl>
            <div><dt>{part} / {unit}</dt><dd>{count(detail?.volumes.length)} / {number(chapters)}</dd></div>
            <div><dt>设定 / 角色</dt><dd>{count(metrics?.entities ?? project.entity_count)} / {count(metrics?.roles)}</dd></div>
            <div><dt>剧情线 / 伏笔</dt><dd>{count(metrics?.plotlines)} / {count(metrics?.foreshadowing)}</dd></div>
          </dl>
        </section>
        {loadError && <p role="alert" className="form-error">{loadError}
          <Button type="button" variant="ghost" onClick={() => { setLoadError(''); setAttempt(attempt + 1) }}>重试</Button></p>}
        <section className="review-plan">
          <div><strong>篇幅与规划</strong>
            <Button type="button" variant="ghost" disabled={busy || !detail}
              onClick={() => setDraft({ name: book.name, premise: book.premise, planningPolicy: policy })}>
              <SlidersHorizontal size={14} />编辑作品与规划
            </Button>
          </div>
          <p>目标 {number(goal)} 字 · 每{unit} {number(policy.targetWordsPerChapter)} 字 · 预计 {policy.plannedVolumes} {part}</p>
          <p>伏笔 {policy.foreshadowingStages.length} 阶段 · {density[policy.foreshadowingDensity]}密度</p>
        </section>
      </div>}
      <footer>
        {draft ? <>
          <Button type="submit" className="launch-cta" disabled={busy || !draft.name.trim()}>{busy ? '正在保存…' : '保存修改'}</Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => { setDraft(undefined); setSaveError('') }}>取消</Button>
        </> : <>
          <Button type="button" className="launch-cta" disabled={busy} onClick={() => enter('/storyline')}>进入创作工作台<ArrowUpRight size={16} /></Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => enter('/write')}><PenLine size={15} />直达写作室</Button>
        </>}
      </footer>
    </form>
    <LiveBlueprint format={format} title={draft?.name ?? book.name} policy={policy}
      review={{ written, chapters, volumes: detail?.volumes, loading, percent }} />
  </>
}
