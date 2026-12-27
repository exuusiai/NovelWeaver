import { PlotlineDraft } from '../components/PlotlineDraft'
import { ledgerIndex, ledgerKeys, planningPolicy } from '../../shared/planning'
import { useActivity } from '../activity-context'
import { longFormat } from '../../shared/formats'
import { modes } from '../formats'
import { creationNotice, generate, undoAdditions, type CreationResult } from '../creation'
import { InlineDraft } from '../components/InlineDraft'
import { useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  AlertTriangle, CheckCircle2, EyeOff, Layers, PenLine, Plus, Sparkles, Trash2,
} from 'lucide-react'
import { api, patch, post, remove, reportError } from '../api'
import { useProject } from '../project-context'
import type { Chapter, FormatProfile, Entity, ForeshadowingV2, Plotline, StoryEvent, StoryBeat } from '../types'
import { Badge, Button, EmptyState, Field, Input, LoadingState, Modal, Textarea, tooltip } from '../components/ui'

function parseJsonList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch {
    return []
  }
}

export function StorylineStudio() {
  const { projectId, project, reloadProjects } = useProject()
  const policy = project?.planningPolicy ?? planningPolicy(project?.word_goal ?? 100000)
  const stages = ledgerKeys(policy)
  const labels = policy.foreshadowingStages
  const navigate = useNavigate()
  const [formats, setFormats] = useState<FormatProfile[]>([])
  const [events, setEvents] = useState<StoryEvent[]>([])
  const [plotlines, setPlotlines] = useState<Plotline[]>([])
  const [chapters, setChapters] = useState<Pick<Chapter, 'id' | 'position' | 'title'>[]>([])
  const [beats, setBeats] = useState<StoryBeat[]>([])
  const [clues, setClues] = useState<ForeshadowingV2[]>([])
  const [alerts, setAlerts] = useState<Array<{ id: string; title: string; alertType: string; message: string }>>([])
  const [beatOpen, setBeatOpen] = useState(false)
  const [editingBeat, setEditingBeat] = useState<StoryBeat | null>(null)
  const [clueDraft, setClueDraft] = useState<ForeshadowingV2 | null>(null)
  const [form, setForm] = useState({
    title: '',
    plotlineId: '',
    chapterId: '',
    beatType: 'rising',
    storyTick: '',
    goal: '',
    conflict: '',
    turn: '',
    canWriteText: '',
    secretText: '',
    shouldNoticeText: '',
    mustNotKnowText: '',
  })

  const activeFormat = longFormat(project?.format_type)
  const mode = modes[activeFormat]
  const location = useLocation()
  const [notice, setNotice] = useState<string>(location.state?.id === projectId ? location.state.notice || '' : '')
  const [batch, setBatch] = useState<CreationResult>()
  const undoBatch = async () => {
    if (!batch) return
    await undoAdditions(projectId, batch)
    setBatch(undefined)
    setNotice('已撤销本次写入。')
    await Promise.all([load(), reloadProjects()])
  }
  const [generating, setGenerating] = useState(false)
  const [world, setWorld] = useState<Pick<Entity, 'id' | 'name' | 'summary'>[]>([])
  const activeProfile = useMemo(() => formats.find((f) => f.id === activeFormat), [formats, activeFormat])

  const load = async () => {
    if (!projectId) return
    const [fmtRes, plRes, chRes, beatRes, clueRes, entityRes] = await Promise.all([
      api<{ formats: FormatProfile[] }>('/api/v2/formats'),
      api<{ plotlines: Plotline[]; events: StoryEvent[] }>(`/api/projects/${projectId}/plot`),
      api<typeof chapters>(`/api/projects/${projectId}/chapters?view=outline`),
      api<{ beats: StoryBeat[] }>(`/api/projects/${projectId}/beats`),
      api<{ items: ForeshadowingV2[]; alerts: Array<{ id: string; title: string; alertType: string; message: string }> }>(
        `/api/projects/${projectId}/foreshadowing-v2`,
      ),
      api<typeof world>(`/api/projects/${projectId}/entities?starter=1`),
    ])
    setWorld(entityRes)
    setFormats(fmtRes.formats)
    setPlotlines(plRes.plotlines)
    setEvents(plRes.events)
    setChapters(chRes)
    setBeats(beatRes.beats)
    setClues(clueRes.items)
    setAlerts(clueRes.alerts)
  }

  useEffect(() => { void load().catch(reportError) }, [projectId])

  const activity = useActivity()
  const generateBeats = () => activity.run(async ({ signal }) => {
    setGenerating(true)
    try {
      const result = await generate(projectId, 'beats', {}, signal)
      setBatch(result.beats.length ? result : undefined)
      setNotice(creationNotice(result))
      await Promise.all([load(), reloadProjects()])
    } finally { setGenerating(false) }
  })

  const openCreateBeat = (plotlineId?: string) => {
    setEditingBeat(null)
    setForm({
      title: '',
      plotlineId: plotlineId ?? plotlines[0]?.id ?? '',
      chapterId: '',
      beatType: activeProfile?.beatTypes[0]?.id || 'rising',
      storyTick: '',
      goal: '',
      conflict: '',
      turn: '',
      canWriteText: '',
      secretText: '',
      shouldNoticeText: '',
      mustNotKnowText: '',
    })
    setBeatOpen(true)
  }

  const openEditBeat = (beat: StoryBeat) => {
    setEditingBeat(beat)
    let targetEffect: { shouldNotice?: string[]; mustNotKnow?: string[] } = {}
    try { targetEffect = JSON.parse(beat.target_reader_effect || '{}') } catch { /* ignore */ }
    setForm({
      title: beat.title,
      plotlineId: beat.plotline_id || '',
      chapterId: beat.chapter_id || '',
      beatType: beat.beat_type || 'rising',
      storyTick: beat.story_tick !== null && beat.story_tick !== undefined ? String(beat.story_tick) : '',
      goal: beat.goal,
      conflict: beat.conflict,
      turn: beat.turn,
      canWriteText: parseJsonList(beat.can_write).join('\n'),
      secretText: parseJsonList(beat.secret_constraints).join('\n'),
      shouldNoticeText: (targetEffect.shouldNotice || []).join('\n'),
      mustNotKnowText: (targetEffect.mustNotKnow || []).join('\n'),
    })
    setBeatOpen(true)
  }

  const saveBeat = async () => {
    if (form.storyTick.trim() && !Number.isInteger(Number(form.storyTick))) throw new Error('故事时间刻度需要填写整数。')
    const splitLines = (text: string) => text.split('\n').map((s) => s.trim()).filter(Boolean)
    const payload = {
      title: form.title.trim(),
      plotlineId: form.plotlineId || null,
      chapterId: form.chapterId || null,
      beatType: form.beatType,
      storyTick: form.storyTick.trim() ? Number(form.storyTick) : null,
      goal: form.goal.trim(),
      conflict: form.conflict.trim(),
      turn: form.turn.trim(),
      canWrite: splitLines(form.canWriteText),
      secretConstraints: splitLines(form.secretText),
      targetReaderEffect: {
        ...(editingBeat ? JSON.parse(editingBeat.target_reader_effect || '{}') : {}),
        shouldNotice: splitLines(form.shouldNoticeText),
        mustNotKnow: splitLines(form.mustNotKnowText),
      },
    }
    if (editingBeat) {
      await patch(`/api/beats/${editingBeat.id}`, payload)
    } else {
      await post(`/api/projects/${projectId}/beats`, payload)
    }
    setBeatOpen(false)
    await load()
  }

  const deleteBeat = async (id: string) => {
    await remove(`/api/beats/${id}`)
    await load()
  }

  const currentStage = clueDraft ? stages[ledgerIndex(policy, clueDraft.stage, clueDraft.status === 'resolved')] : undefined
  const saveClueMeta = async () => {
    if (!clueDraft) return
    await patch(`/api/foreshadowing/${clueDraft.id}/meta`, {
      title: clueDraft.title,
      stage: currentStage,
      authorTruth: clueDraft.author_truth,
      targetReaderEffect: clueDraft.target_reader_effect,
      misdirectionPlan: clueDraft.misdirection_plan,
    })
    setClueDraft(null)
    await load()
  }

  const lanes = useMemo(() => {
    const grouped: Array<{ line?: Plotline; id: string; name: string; color: string; summary: string; items: StoryBeat[] }> = plotlines.map((p) => ({
      line: p, id: p.id,
      name: p.name,
      color: p.color || '#13766f',
      summary: p.summary,
      items: beats.filter((b) => b.plotline_id === p.id),
    }))
    const unassigned = beats.filter((b) => !b.plotline_id || !plotlines.some((p) => p.id === b.plotline_id))
    if (unassigned.length || grouped.length === 0) {
      grouped.push({ id: '', name: '未归类节拍 / 独立场景', color: '#64716d', summary: '尚未归属具体故事线的场景节拍', items: unassigned })
    }
    return grouped
  }, [plotlines, beats])

  const beatFields = beatOpen && (
    <div className="form-grid">
      <Field label="节拍标题"><Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="例如：钟楼试探管理员" /></Field>
      <Field label="所属故事线">
        <select className="input" value={form.plotlineId} onChange={(e) => setForm({ ...form, plotlineId: e.target.value })}>
          <option value="">未归类</option>
          {plotlines.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </Field>
      <Field label={`关联${activeProfile?.hierarchyLabels.unit || '章节'}`}>
        <select className="input" value={form.chapterId} onChange={(e) => setForm({ ...form, chapterId: e.target.value })}>
          <option value="">暂不绑定</option>
          {chapters.map((c) => <option key={c.id} value={c.id}>{String(c.position + 1).padStart(2, '0')} {c.title}</option>)}
        </select>
      </Field>
      <Field label="节拍类型">
        <select className="input" value={form.beatType} onChange={(e) => setForm({ ...form, beatType: e.target.value })}>
          {(activeProfile?.beatTypes || [{ id: 'rising', label: '推进' }]).map((bt) => (
            <option key={bt.id} value={bt.id}>{bt.label}</option>
          ))}
        </select>
      </Field>
      <Field label="故事时间刻度 (Story Tick，可选整数)"><Input type="number" value={form.storyTick} onChange={(e) => setForm({ ...form, storyTick: e.target.value })} placeholder="用于双时序事实查询" /></Field>
      <Field label="本场剧情目标"><Textarea rows={2} value={form.goal} onChange={(e) => setForm({ ...form, goal: e.target.value })} placeholder="这一场必须推进什么动作与状态变化？" /></Field>
      <Field label="冲突"><Textarea rows={2} value={form.conflict} onChange={e => setForm({ ...form, conflict: e.target.value })} /></Field>
      <Field label="转折"><Textarea rows={2} value={form.turn} onChange={e => setForm({ ...form, turn: e.target.value })} /></Field>
      <Field label="可以直接写进正文（CAN_WRITE，每行一条）"><Textarea rows={3} value={form.canWriteText} onChange={(e) => setForm({ ...form, canWriteText: e.target.value })} placeholder="例如：\n林雾询问火灾记录\n管理员下意识按住口袋" /></Field>
      <Field label="只能暗中遵守的秘密（SECRET_CONSTRAINTS，严禁直说，每行一条）"><Textarea rows={3} value={form.secretText} onChange={(e) => setForm({ ...form, secretText: e.target.value })} placeholder="例如：\n管理员伪造了火灾记录\n口袋里是能开暗柜的缺角铜钥匙" /></Field>
      <Field label="希望读者注意/怀疑什么（每行一条）"><Textarea rows={2} value={form.shouldNoticeText} onChange={(e) => setForm({ ...form, shouldNoticeText: e.target.value })} placeholder="例如：管理员紧张、口袋里有硬物" /></Field>
      <Field label="禁止读者此时猜破什么（每行一条）"><Textarea rows={2} value={form.mustNotKnowText} onChange={(e) => setForm({ ...form, mustNotKnowText: e.target.value })} placeholder="例如：钥匙能打开藏着真实火灾记录的暗柜" /></Field>
    </div>
  )

  return (
    <div className="storyline-studio">
      <section className="format-switcher-bar">
        <div className="format-switcher-head">
          <div><span className="edition">{mode.kicker} · {mode.structure}</span><p>{activeProfile?.tagline}</p></div>
          <div className="button-row">{generating && <Button variant="secondary" onClick={activity.pause}>暂停并重新编辑</Button>}
          <Button className="one-click" onClick={generateBeats} disabled={generating}>
            {generating ? '正在编排新节拍…' : '一键生成并写入节拍'}
          </Button></div>
        </div>
        {generating && <LoadingState label="正在梳理事件、冲突与读者线索" />}
        {notice && <div role="status" className="creation-notice">{notice}{batch && <Button variant="ghost" disabled={generating} onClick={undoBatch}>撤销写入</Button>}<Button variant="ghost" onClick={() => setNotice('')}>关闭</Button></div>}
        {project && <InlineDraft kind="projects" id={projectId} name={project.name} summary={project.premise} refresh={reloadProjects} />}
        {!!world.length && <details className="starter-world" open={world.length <= 4}>
          <summary>角色与设定 · {world.length}</summary>
          <div>{world.map(item => <InlineDraft key={item.id} kind="entities" {...item} refresh={load} />)}</div>
        </details>}
      </section>

      <section className="storyline-lanes-section">
        <header className="section-bar">
          <div>
            <h3><Layers size={16} /> {mode.story} · {beats.length} 个节拍</h3>
            <span>先标出可写线索和保密内容，再从节拍进入写作台。</span>
          </div>
          <Button variant="secondary" onClick={() => openCreateBeat()}><Plus size={15} /> 新增{activeProfile?.hierarchyLabels.beat}</Button>
        </header>
        {beats.length === 0 && (
          <EmptyState
            icon={<Layers />}
            title="还没有场景节拍"
            text="拆分分卷细纲时会自动创建节拍，也可以手动添加并关联章节。"
            action={<Button onClick={() => openCreateBeat()}><Plus size={15} /> 创建第一个场景节拍</Button>}
          />
        )}
        {(!!plotlines.length || !!beats.length) && (
          <div className="storyline-lanes">
            {lanes.map((lane) => (
              <div key={lane.id || 'unassigned'} className="storyline-lane">
                <div className="lane-header" style={{ borderLeftColor: lane.color }}>
                  {lane.line ? <PlotlineDraft line={lane.line} events={events} chapters={chapters} beats={lane.items} clues={clues} refresh={load} />
                    : <strong>{lane.name}</strong>}
                  <Button variant="ghost" onClick={() => openCreateBeat(lane.id)}><Plus size={13} /> 添加节拍</Button>
                </div>
                <div className="lane-beats">
                  {lane.items.length === 0 ? (
                    <div className="lane-empty">暂无节拍，点击右上角添加</div>
                  ) : (
                    lane.items.map((beat) => {
                      if (beatOpen && editingBeat?.id === beat.id) return (
                        <article key={beat.id} className="beat-card editing">
                          {beatFields}
                          <div className="beat-actions">
                            <Button variant="ghost" onClick={() => setBeatOpen(false)}>取消</Button>
                            <Button onClick={saveBeat} disabled={!form.title.trim()}>保存节拍</Button>
                          </div>
                        </article>
                      )
                      const secrets = parseJsonList(beat.secret_constraints)
                      const ch = chapters.find((c) => c.id === beat.chapter_id)
                      return (
                        <article key={beat.id} className={`beat-card status-${beat.status}`}>
                          <div className="beat-card-top">
                            <Badge tone={beat.status === 'done' ? 'teal' : beat.status === 'conflict' ? 'red' : 'neutral'}>
                              {beat.status === 'done' ? '已完成' : beat.status === 'conflict' ? '目标冲突' : activeProfile?.beatTypes.find(t => t.id === beat.beat_type)?.label || beat.beat_type}
                            </Badge>
                            {beat.story_tick !== null && <span className="tick-chip">Tick {beat.story_tick}</span>}
                            <button className="beat-del" onClick={() => void deleteBeat(beat.id).catch(reportError)} {...tooltip('删除节拍')}><Trash2 size={13} /></button>
                          </div>
                          <h4 onClick={() => openEditBeat(beat)}>{beat.title}</h4>
                          <p className="beat-goal">{beat.goal || '未填写场景目标'}</p>
                          {beat.conflict && <p className="beat-goal">冲突 · {beat.conflict}</p>}
                          {beat.turn && <p className="beat-goal">转折 · {beat.turn}</p>}
                          {ch && <small className="beat-chapter">关联：{ch.title}</small>}
                          <div className="beat-badges">
                            {secrets.length > 0 && <span className="secret-pill"><EyeOff size={11} /> {secrets.length} 条保密约束</span>}
                            {beat.status === 'done' && <span className="done-pill"><CheckCircle2 size={11} /> 已采纳</span>}
                          </div>
                          <div className="beat-actions">
                            <Button variant="ghost" onClick={() => openEditBeat(beat)}>微调</Button>
                            <Button
                              variant="secondary"
                              onClick={() => navigate(`/write?beatId=${beat.id}${beat.chapter_id ? `&chapterId=${beat.chapter_id}` : ''}`)}
                            >
                              <PenLine size={13} /> 双视角写作
                            </Button>
                          </div>
                        </article>
                      )
                    })
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="foreshadowing-v2-section">
        <header className="section-bar">
          <div>
            <h3><Sparkles size={16} /> 伏笔台账 · {stages.length} 阶段</h3>
            <span>伏笔不仅记录“写了什么”，更追踪盲测读者的注意度与前文铺垫证据链</span>
          </div>
        </header>
        {alerts.length > 0 && (
          <div className="clue-alerts">
            {alerts.map((a) => (
              <div key={`${a.id}-${a.alertType}`} className="clue-alert-item">
                <AlertTriangle size={14} />
                <span>{a.message}</span>
              </div>
            ))}
          </div>
        )}
        <div className="clue-grid">
          {clues.map((clue) => {
            if (clueDraft?.id === clue.id) return <article key={clue.id} className="clue-card editing">
              <div className="form-grid">
                <Field label="伏笔标题"><Input value={clueDraft.title} onChange={e => setClueDraft({ ...clueDraft, title: e.target.value })} /></Field>
                <Field label="当前阶段">
                  <select className="input" value={currentStage} onChange={(e) => setClueDraft({ ...clueDraft, stage: e.target.value })}>
                    {stages.map((s, i) => <option key={s} value={s}>{labels[i]}</option>)}
                  </select>
                </Field>
                <Field label="作者知道的真相（物理隔离，Blind Reader 不可见）">
                  <Textarea rows={3} value={clueDraft.author_truth} onChange={(e) => setClueDraft({ ...clueDraft, author_truth: e.target.value })} placeholder="填写完整真相，系统会自动阻止 Writer 提前剧透" />
                </Field>
                <Field label="希望读者现阶段如何理解">
                  <Textarea rows={2} value={clueDraft.target_reader_effect} onChange={(e) => setClueDraft({ ...clueDraft, target_reader_effect: e.target.value })} placeholder="例如：只觉得口袋里的东西重要，不要确定用途" />
                </Field>
                <Field label="误导/强化计划">
                  <Textarea rows={2} value={clueDraft.misdirection_plan} onChange={(e) => setClueDraft({ ...clueDraft, misdirection_plan: e.target.value })} placeholder="例如：第五章由看门人谎称是酒窖钥匙" />
                </Field>
              </div>
              <div className="beat-actions">
                <Button variant="ghost" onClick={() => setClueDraft(null)}>取消</Button>
                <Button onClick={saveClueMeta} disabled={!clueDraft.title.trim()}>保存伏笔台账</Button>
              </div>
            </article>
            const stageIdx = ledgerIndex(policy, clue.stage, clue.status === 'resolved')
            const evidenceCount = parseJsonList(clue.evidence_refs).length
            return (
              <article key={clue.id} className="clue-card">
                <div className="clue-card-head">
                  <strong>{clue.title}</strong>
                  <Badge tone={clue.status === 'resolved' ? 'teal' : 'amber'}>{labels[stageIdx]}</Badge>
                </div>
                <div className="stage-bar">
                  {stages.map((s, i) => (
                    <i key={s} className={i <= stageIdx ? 'filled' : ''} title={labels[i]} />
                  ))}
                </div>
                <p className="clue-truth"><strong>作者真相（隔离）：</strong>{clue.author_truth || clue.notes || '点击补充作者真相与预期读者反应'}</p>
                <div className="clue-meta">
                  <span>读者显著度：{clue.actual_reader_salience}</span>
                  <span>原文证据：{evidenceCount} 条</span>
                  <Button variant="ghost" onClick={() => setClueDraft({ ...clue, stage: stages[stageIdx] })}>微调</Button>
                </div>
              </article>
            )
          })}
        </div>
      </section>

      {beatOpen && !editingBeat && (
        <Modal
          title="新增场景节拍"
          onClose={() => setBeatOpen(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setBeatOpen(false)}>取消</Button>
              <Button onClick={saveBeat} disabled={!form.title.trim()}>保存节拍</Button>
            </>
          }
        >
          {beatFields}
        </Modal>
      )}
    </div>
  )
}
