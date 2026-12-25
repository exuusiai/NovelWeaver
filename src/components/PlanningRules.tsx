import { useId, useState } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import { longFormat, maxParts, maxUnits, structureUnits, type LongFormat } from '../../shared/formats'
import { chaptersPerVolume, presetStages, suggestVolumes, type PlanningPolicy } from '../../shared/planning'
import { patch } from '../api'
import { useProject } from '../project-context'
import { Button } from './ui'

const presets = { light: '轻量', standard: '标准', mystery: '悬疑', custom: '自定义' }
const number = (n: number) => n.toLocaleString('zh-CN')

export function PlanningFields({ value, onChange, format, creating = false }: {
  value: PlanningPolicy
  onChange: (value: PlanningPolicy) => void
  format: LongFormat
  creating?: boolean
}) {
  const [part, unit] = structureUnits[format]
  const goalId = useId()
  const [manualVolumes, setManualVolumes] = useState(!creating)
  const suggested = suggestVolumes(value.wordGoal)
  const preset = value.foreshadowingPreset
  const update = (changes: Partial<PlanningPolicy>) => {
    const next = { ...value, ...changes }
    if (changes.wordGoal !== undefined && !manualVolumes)
      next.plannedVolumes = suggestVolumes(next.wordGoal)
    if (changes.wordGoal !== undefined || changes.plannedVolumes !== undefined || changes.targetWordsPerChapter !== undefined)
      next.plannedChaptersPerVolume = chaptersPerVolume(next.wordGoal, next.plannedVolumes || 1, next.targetWordsPerChapter || 3000)
    onChange(next)
  }
  const goal = <input className="input" id={goalId} type="number" min={1} max={100000000} required
    placeholder="自定义" value={value.wordGoal || ''} onChange={e => update({ wordGoal: +e.target.value })} />
  return <>
    {creating && <div className="word-settings">
      <label htmlFor={goalId}>目标总字数</label>
      <div>{[10, 30, 50, 100].map(n => <button type="button" key={n} aria-pressed={value.wordGoal === n * 10000}
        onClick={() => update({ wordGoal: n * 10000 })}>{n}万</button>)}{goal}</div>
    </div>}
    <div className="policy-fields">
      {!creating && <label>目标总字数{goal}</label>}
      <label>每{unit}目标字数<input className="input" type="number" min={500} max={20000} required
        value={value.targetWordsPerChapter || ''} onChange={e => update({ targetWordsPerChapter: +e.target.value })} /></label>
      <label>预计{part}数<input className="input" type="number" min={1} max={maxParts} required
        value={value.plannedVolumes || ''} onChange={e => { setManualVolumes(true); update({ plannedVolumes: +e.target.value }) }} /></label>
      <label>每{part}预计{unit}数<input className="input" type="number" min={1} max={maxUnits} required
        value={value.plannedChaptersPerVolume || ''} onChange={e => update({ plannedChaptersPerVolume: +e.target.value })} /></label>
      <label>伏笔阶段<select className="input" value={preset} onChange={e => {
        const key = e.target.value as PlanningPolicy['foreshadowingPreset']
        update({ foreshadowingPreset: key, foreshadowingStages: key === 'custom' ? value.foreshadowingStages : presetStages[key] })
      }}>
        {Object.entries(presets).map(([key, label]) => <option key={key} value={key}>{label}{key !== 'custom' && ' · ' + presetStages[key as keyof typeof presetStages].length + ' 阶段'}</option>)}
      </select></label>
      <label>伏笔密度<select className="input" value={value.foreshadowingDensity}
        onChange={e => update({ foreshadowingDensity: e.target.value as PlanningPolicy['foreshadowingDensity'] })}>
        <option value="low">低</option><option value="medium">中</option><option value="high">高</option>
      </select></label>
      {preset === 'custom' && <label className="custom-stages">自定义阶段（用逗号分隔，最后一项表示已回收）
        <input className="input" required value={value.foreshadowingStages.join('，')}
          onChange={e => update({ foreshadowingStages: e.target.value.split(/[,，、]/) })} /></label>}
    </div>
    {suggested !== value.plannedVolumes && <button type="button" className="suggest-volumes"
      onClick={() => { setManualVolumes(false); update({ plannedVolumes: suggested }) }}>按目标字数调整为 {suggested} {part}</button>}
  </>
}

export function PlanningRules({ chapterCount }: { chapterCount?: number }) {
  const { project, reloadProjects } = useProject()
  const [draft, setDraft] = useState<PlanningPolicy>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  if (!project?.planningPolicy) return null
  const policy = draft ?? project.planningPolicy
  const format = longFormat(project.format_type)
  const [part, unit] = structureUnits[format]
  const count = chapterCount ?? project.chapter_count ?? 0
  const projected = count * policy.targetWordsPerChapter
  const total = policy.plannedChaptersPerVolume * policy.plannedVolumes
  const save = async () => {
    if (!draft || saving) return
    setSaving(true)
    setError('')
    try {
      await patch(`/api/projects/${project.id}/planning-policy`, draft)
      await reloadProjects()
      setDraft(undefined)
    } catch (caught) { setError((caught as Error).message) }
    finally { setSaving(false) }
  }
  return <section className="planning-rules" aria-label="篇幅与规划规则">
    <header>
      <div aria-live="polite">
        <strong>目标 {number(policy.wordGoal)} 字</strong> · 已规划 {count} {unit} × {number(policy.targetWordsPerChapter)} 字 ≈ {number(projected)} 字
        （覆盖率 {Math.round(projected / Math.max(1, policy.wordGoal) * 100)}%）
      </div>
      <Button variant="ghost" disabled={saving} aria-expanded={!!draft} onClick={() => { setError(''); setDraft(draft ? undefined : policy) }}>
        <SlidersHorizontal size={14} />篇幅与规划规则
      </Button>
    </header>
    <p>预计 {policy.plannedVolumes} {part} × {policy.plannedChaptersPerVolume} {unit}，共 {total} {unit}，约 {number(total * policy.targetWordsPerChapter)} 字　·　{presets[policy.foreshadowingPreset]}伏笔 · {policy.foreshadowingStages.join(' → ')}</p>
    {draft && <form onSubmit={e => { e.preventDefault(); void save() }}>
      <PlanningFields value={draft} format={format} onChange={setDraft} />
      <footer>
        <span>修改目标字数或卷数会重算每卷章数。保存后用于下一次生成与拆分，保留现有章节。</span>
        <Button type="submit" disabled={saving}>保存规则</Button>
      </footer>
      {error && <p role="alert" className="form-error">{error}</p>}
    </form>}
  </section>
}
