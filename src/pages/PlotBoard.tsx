import { PlanningRules } from '../components/PlanningRules'
import { useActivity } from '../activity-context'
import { useLocation, useNavigate } from 'react-router-dom'
import { OutlineTree, type OutlineChapter, type SplitState } from '../components/OutlineTree'
import { StorylineStudio } from './StorylineStudio'
import { CopyCandidate } from '../components/WriteCandidate'
import { PlotlineDraft } from '../components/PlotlineDraft'
import { modes } from '../formats'
import { longFormat } from '../../shared/formats'
import { useEffect, useMemo, useRef, useState } from 'react'
import { BookPipeline } from '../components/BookPipeline'
import { PlotWorkshop } from '../components/PlotWorkshop'
import { streamDraft, adoptSuggestion, type Suggestion } from '../plot-drafts'
import { PenLine, CalendarClock, Check, ChevronLeft, ChevronRight, CircleDot, Compass, Edit3, Flag, GitBranch, Loader2, Plus, RefreshCw, Rows3, Save, Sparkles } from 'lucide-react'
import { api, generateCandidate, patch, post, reportError, userMessage, requireCandidate } from '../api'
import { useManuscriptAnalysis } from '../use-manuscript-analysis'
import { useProject } from '../project-context'
import type { Foreshadowing, GenerationResult, StoryBeat, Volume, Plotline, StoryEvent, StoryOutline } from '../types'
import { Badge, Button, Field, Input, LoadingState, MarkdownLike, Modal, Textarea } from '../components/ui'

type PlotData = { plotlines: Plotline[]; events: StoryEvent[]; foreshadowing: Foreshadowing[] }
type StoryMode = 'single' | 'ensemble' | 'episodic' | 'shifting' | 'mosaic' | 'exploratory'

const storyModes: Array<{ value: StoryMode; label: string; text: string }> = [
  { value: 'single', label: '单核推进', text: '围绕一个相对稳定的目标或核心人物持续升级' },
  { value: 'ensemble', label: '群像交织', text: '多个角色各有目标，彼此行动共同改变局势' },
  { value: 'episodic', label: '单元串联', text: '每个单元相对独立，由固定场域、角色或主题连接' },
  { value: 'shifting', label: '主线转移', text: '关注中心会更替，旧目标的后果推动新目标接管' },
  { value: 'mosaic', label: '多中心拼图', text: '不同视角提供局部真相，整体意义逐渐显现' },
  { value: 'exploratory', label: '探索式结构', text: '暂不预设终点，以发现、变化与阶段性选择推进' },
]

const guideSteps = [
  { title: '选择故事形态', field: 'synopsis', label: '剧情梗概', text: '先确定叙事如何持续运转，不要求一定存在唯一主线。' },
  { title: '建立叙事支点', field: 'focus', label: '关注中心', text: '明确读者期待什么，以及什么能在目标变化后维持连续性。' },
  { title: '设计驱动力更替', field: 'shifts', label: '驱动力如何更替', text: '规划阶段目标如何产生、失效、转移或彼此接力。' },
  { title: '构建压力网络', field: 'opposition', label: '压力网络', text: '让人物、环境、制度和信息差共同制造变化。' },
  { title: '确定节奏与收束', field: 'ending', label: '收束方向', text: '决定按卷、阶段或单元组织，以及开放或闭合到什么程度。' },
] as const

const initialGuide = {
  mode: 'shifting' as StoryMode,
  synopsis: '', focus: '', promise: '', continuity: '', shifts: '', rhythm: '', opposition: '', stakes: '', ending: '', constraints: '',
}

export function PlotBoard() {
  const { projectId, project, reloadProjects, bootstrap, dismissBootstrap } = useProject()
  const initializing = bootstrap?.status === 'running'
  const location = useLocation()
  const navigate = useNavigate()
  const [tab, setTab] = useState('tree')
  const [treeEditing, setTreeEditing] = useState(false)
  const [volumes, setVolumes] = useState<Volume[]>([])
  const [chapters, setChapters] = useState<OutlineChapter[]>([])
  const [beats, setBeats] = useState<StoryBeat[]>([])
  const format = modes[longFormat(project?.format_type)]
  const [data, setData] = useState<PlotData>({ plotlines: [], events: [], foreshadowing: [] })
  const [outlines, setOutlines] = useState<StoryOutline[]>([])
  const [selectedOutlineId, setSelectedOutlineId] = useState('')
  const [outlineDraft, setOutlineDraft] = useState('')
  const [outlineEditing, setOutlineEditing] = useState(false)
  const [outlineInstruction, setOutlineInstruction] = useState('')
  const [view, setView] = useState<'timeline' | 'lanes' | 'board'>('timeline')
  const [eventOpen, setEventOpen] = useState(false)
  const [plotOpen, setPlotOpen] = useState(false)
  const [eventForm, setEventForm] = useState({ title: '', summary: '', storyTime: '', plotlineId: '', location: '' })
  const [plotForm, setPlotForm] = useState({ name: '', type: 'main', summary: '' })
  const [generating, setGenerating] = useState(false)
  const [refining, setRefining] = useState(false)
  const [guideOpen, setGuideOpen] = useState(false)
  const [writingBook, setWritingBook] = useState(false)
  const [directionWorkshopOpen, setDirectionWorkshopOpen] = useState(false)
  const [guideStep, setGuideStep] = useState(0)
  const [guideAction, setGuideAction] = useState<'step' | 'outline' | 'save' | null>(null)
  const [guideError, setGuideError] = useState('')
  const activity = useActivity()
  const guideGenerating = guideAction !== null
  const closeGuide = () => {
    if (guideAction === 'save') return
    activity.pause()
    setGuideOpen(false)
  }
  const [guideResult, setGuideResult] = useState<GenerationResult | null>(null)
  const [guide, setGuide] = useState(initialGuide)
  const [suggestion, setSuggestion] = useState<Suggestion>()
  const [pending, setPending] = useState('')
  const [notice, setNotice] = useState<string>(location.state?.id === projectId ? location.state.notice || '' : '')

  const activeOutline = useMemo(() => outlines.find((item) => item.id === selectedOutlineId) || outlines[0], [outlines, selectedOutlineId])
  const mode = storyModes.find((item) => item.value === guide.mode) || storyModes[0]

  const load = async () => {
    const [plot, outlineRows, groups, units, story] = await Promise.all([
      api<PlotData>(`/api/projects/${projectId}/plot`),
      api<StoryOutline[]>(`/api/projects/${projectId}/outlines`),
      api<Volume[]>(`/api/projects/${projectId}/volumes`),
      api<OutlineChapter[]>(`/api/projects/${projectId}/chapters?view=outline`),
      api<{ beats: StoryBeat[] }>(`/api/projects/${projectId}/beats`),
    ])
    setVolumes(groups); setChapters(units); setBeats(story.beats)
    setData(plot); setOutlines(outlineRows)
    const preferred = outlineRows.find((item) => item.status === 'current') || outlineRows[0]
    setSelectedOutlineId((current) => outlineRows.some((item) => item.id === current) ? current : preferred?.id || '')
  }

  useEffect(() => { if (!initializing && tab !== 'ledger') void load().catch(reportError) }, [projectId, tab, initializing])
  useEffect(() => { if (activeOutline) setOutlineDraft(activeOutline.content) }, [activeOutline?.id, activeOutline?.content])

  const addEvent = async () => { await post(`/api/projects/${projectId}/events`, { ...eventForm, plotlineId: eventForm.plotlineId || null, participants: [], status: 'planned' }); setEventOpen(false); setEventForm({ title: '', summary: '', storyTime: '', plotlineId: '', location: '' }); await load() }
  const addPlotline = async () => { await post(`/api/projects/${projectId}/plotlines`, plotForm); setPlotOpen(false); setPlotForm({ name: '', type: 'main', summary: '' }); await load() }

  const storeOutline = async (result: GenerationResult, title: string, sourcePrompt: string, parentId?: string | null, status: StoryOutline['status'] = 'current') => {
    const saved = await post<StoryOutline>(`/api/projects/${projectId}/outlines`, { title, content: requireCandidate(result).output, sourcePrompt, parentId, status })
    setOutlines((rows) => [saved, ...rows.map((item) => status === 'current' && item.status === 'current' ? { ...item, status: 'archived' as const } : item)])
    setSelectedOutlineId(saved.id); setOutlineDraft(saved.content); setOutlineEditing(false)
    return saved
  }

  const handwriteOutline = async () => {
    // 作者已想好：直接建一版空白大纲进入编辑，与 AI 版本同一套版本管理
    const saved = await post<StoryOutline>(`/api/projects/${projectId}/outlines`, { title: '手写第一版', content: '# 全书大纲\n\n（把你的构思写在这里——卷/阶段、关键转折、结局方向。保存后可继续让 AI 补全。）', sourcePrompt: '手写', status: 'current' })
    setOutlines((rows) => [saved, ...rows.map((item) => item.status === 'current' ? { ...item, status: 'archived' as const } : item)])
    setSelectedOutlineId(saved.id); setOutlineDraft(saved.content); setOutlineEditing(true)
  }
  const generateOutline = () => activity.run(async ({ signal }) => {
    setGenerating(true)
    const prompt = `请为${format.label}生成可修改的${format.plot}，按${format.structure}组织。遵守项目的篇幅、卷章数量和伏笔规划，结合梗概、正史与已有卷章摘要，延续已写情节。资料不足处标明假设。\n\n先判断适合的故事形态，不套三幕式。结构服从作者声明：若梗概或现有资料写明短篇/单线/无支线/实验性结构，必须遵守（主线唯一、可不设支线、不强行分卷）；只有中长篇且作者未限定时，才配置一条贯穿主线加至少两条支线（人物弧/谜团/感情线/势力线），并写清交汇与收束。输出必须包含：故事形态判断、核心读者承诺、主线与支线结构（含交汇点）、叙事驱动力、按卷/阶段/单元展开的大纲、各阶段关注中心与状态变化、关键人物/群体弧、伏笔与回收、结局方向、仍需作者决定的假设。内容要具体到可继续拆分章节。`
    try { await storeOutline(await generateCandidate({ projectId, task: 'outline', prompt }, signal), format.plot, prompt, activeOutline?.id, activeOutline ? 'candidate' : 'current') } finally { setGenerating(false) }
  })

  const refineOutline = () => activity.run(async ({ signal }) => {
    if (!activeOutline || !outlineInstruction.trim()) return
    setRefining(true)
    const prompt = `在保留有效内容的前提下，根据作者要求补全或修订现有大纲。不要只给建议，直接输出修订后的完整大纲。不得强行加入唯一主角或固定主线。\n\n【作者要求】\n${outlineInstruction}\n\n【当前大纲 v${activeOutline.version}】\n${outlineDraft}`
    try {
      await storeOutline(await generateCandidate({ projectId, task: 'outline', prompt }, signal), `大纲修订：${outlineInstruction.slice(0, 28)}`, prompt, activeOutline.id, 'candidate')
      setOutlineInstruction('')
    } finally { setRefining(false) }
  })

  const saveOutline = async () => {
    if (!activeOutline || !outlineDraft.trim()) return
    const saved = await patch<StoryOutline>(`/api/outlines/${activeOutline.id}`, { content: outlineDraft })
    setOutlines((rows) => rows.map((item) => item.id === saved.id ? saved : item)); setOutlineEditing(false)
  }

  const makeCurrent = async () => {
    if (!activeOutline) return
    const saved = await patch<StoryOutline>(`/api/outlines/${activeOutline.id}`, { status: 'current' })
    setOutlines((rows) => rows.map((item) => item.id === saved.id ? saved : item.status === 'current' ? { ...item, status: 'archived' } : item))
  }

  const queue = useRef<string[]>([])
  const [splits, setSplits] = useState<Record<string, SplitState>>({})
  const updateSplit = (id: string, state: SplitState) => setSplits(rows => ({ ...rows, [id]: state }))
  const cancelQueued = (id: string) => {
    const index = queue.current.indexOf(id)
    if (index < 1) return
    queue.current.splice(index, 1)
    updateSplit(id, 'idle')
  }
  const enqueue = (id: string) => {
    if (queue.current.includes(id)) return
    queue.current.push(id)
    if (queue.current.length > 1) {
      updateSplit(id, 'queued')
      return
    }
    // One activity owns the entire FIFO, including refreshes between requests.
    return activity.run(async ({ signal }) => {
      setPending('queue')
      setNotice('')
      const messages: string[] = []
      try {
        while (queue.current.length && !signal.aborted) {
          const current = queue.current[0]
          const title = volumes.find(v => v.id === current)?.title
          updateSplit(current, 'running')
          try {
            const result = await post<{ chapters: number; skippedChapters: number; beats: number }>(
              `/api/volumes/${current}/split-chapters`, {}, signal)
            updateSplit(current, 'done')
            messages.push(`《${title}》已写入 ${result.chapters} 章细纲，生成或更新 ${result.beats} 个节拍。${result.skippedChapters ? '保留已有作品 ' + result.skippedChapters + ' 章。' : ''}`)
          } catch (error) {
            if (signal.aborted) break
            updateSplit(current, 'failed')
            messages.push(`《${title}》拆分失败，可单独重试。${userMessage(error)}`)
          }
          setNotice(messages.join(' '))
          await Promise.all([load(), reloadProjects()]).catch(reportError)
          queue.current.shift()
        }
      } finally {
        for (const id of queue.current.splice(0)) updateSplit(id, 'idle')
        setPending('')
      }
    })
  }

  const split = (full = false) => activity.run(async ({ signal }) => {
    if (!activeOutline) return
    setPending(full ? 'full' : 'book')
    setSplits({})
    setNotice('')
    try {
      const result = await post<{ volumes: number; chapters: number; skippedChapters: number; plotlines: number; events: number
        failedVolumes: { id: string; title: string; error: string }[] }>(
        `/api/outlines/${activeOutline.id}/split-volumes`, { includeChapters: full }, signal)
      const failures = result.failedVolumes
      if (failures.length) {
        for (const failure of failures) updateSplit(failure.id, 'failed')
        setNotice(`已保存 ${result.volumes - failures.length}/${result.volumes} 卷，共写入 ${result.chapters} 章细纲。请展开以下分卷单独重试。 ` +
          failures.map(f => `《${f.title}》${userMessage(f.error)}`).join(' '))
      } else {
        setNotice(full ? '已拆分 ' + result.volumes + ' 卷，写入 ' + result.chapters + ' 章细纲，保留 ' + result.skippedChapters + ' 章已有作品。'
          : `已写入 ${result.volumes} 卷细纲，新增 ${result.plotlines} 条剧情线、${result.events} 个事件。展开分卷，继续拆分逐章细纲。`)
      }
    } finally {
      await Promise.all([load(), reloadProjects()]).catch(reportError)
      setPending('')
    }
  })

  const { analyzing, analysisNotice, analyzeManuscript } = useManuscriptAnalysis(projectId, load)

  const openGuide = () => {
    setGuide((current) => ({ ...current, synopsis: current.synopsis || project?.premise || '' }))
    setGuideError(''); setSuggestion(undefined); setGuideOpen(true)
  }

  const stepMaterial = () => {
    if (guideStep === 0) return `故事形态：${mode.label}\n梗概：${guide.synopsis}`
    if (guideStep === 1) return `关注中心：${guide.focus}\n读者承诺：${guide.promise}\n连续性支点：${guide.continuity}`
    if (guideStep === 2) return `驱动力更替：${guide.shifts}\n组织节奏：${guide.rhythm}`
    if (guideStep === 3) return `压力网络：${guide.opposition}\n代价与风险：${guide.stakes}`
    return `收束方向：${guide.ending}\n硬性约束：${guide.constraints}`
  }

  const requestGuide = async (task: 'plot' | 'outline', prompt: string) => activity.run(async controller => {
    setSuggestion(undefined)
    setGuideAction(task === 'plot' ? 'step' : 'outline')
    setGuideError('')
    try {
      if (task === 'outline') {
        const result = await generateCandidate({ projectId, task, prompt }, controller.signal)
        if (!controller.signal.aborted) setGuideResult(result)
      } else {
        setSuggestion({ text: '', ready: false })
        const text = await streamDraft(projectId, prompt, controller.signal, text => setSuggestion({ text, ready: false }))
        if (!controller.signal.aborted) setSuggestion({ text, ready: true })
      }
    } catch (error) {
      if (!controller.signal.aborted) setGuideError('生成失败：' + (error as Error).message)
    } finally {
      setGuideAction(null)
    }
  })
  const goToStep = (index: number) => {
    setGuideStep(index); setSuggestion(undefined); setGuideError(''); setGuideResult(null)
  }

  const autocompleteStep = async () => {
    const prompt = `你正在协助作者完成五步创作向导的第 ${guideStep + 1} 步“${guideSteps[guideStep].title}”。作品采用“${mode.label}”：${mode.text}。\n项目梗概：${guide.synopsis || project?.premise || '尚未确定'}\n当前填写：\n${stepMaterial()}\n\n请补全“${guideSteps[guideStep].label}”输入框。保留作者已有的具体设定和约束，结合其他字段补充细节。只输出可直接写入该输入框的一版完整正文，不要标题、选项、分析或解释。`
    await requestGuide('plot', prompt)
  }

  const generateGuide = async () => {
    const prompt = `把以下五步构思整理成具体、可编辑、可继续扩展的故事方案。故事形态为“${mode.label}”，不得套用唯一主角或固定主线。必须输出：叙事引擎、阶段/卷/单元结构、每阶段关注中心、驱动力更替规则、关键事件候选、人物或群体状态变化、伏笔承诺、收束方式、风险检查、需要作者确认的假设。信息不足处主动给出合理候选并标记为假设。\n\n梗概：${guide.synopsis}\n关注中心：${guide.focus}\n读者承诺：${guide.promise}\n连续性支点：${guide.continuity}\n驱动力更替：${guide.shifts}\n节奏组织：${guide.rhythm}\n压力网络：${guide.opposition}\n代价与风险：${guide.stakes}\n收束方向：${guide.ending}\n硬性约束：${guide.constraints}`
    await requestGuide('outline', prompt)
  }

  const adoptGuide = async () => {
    if (!guideResult) return
    setGuideAction('save'); setGuideError('')
    try {
      await storeOutline(guideResult, `${mode.label}创作方案`, '五步创作向导', null, 'current')
      setGuideOpen(false); goToStep(0)
      document.querySelector('.outline-workbench')?.scrollIntoView({ block: 'start' })
    } catch (error) { setGuideError('采纳失败：' + (error as Error).message) }
    finally { setGuideAction(null) }
  }

  const typeLabel = (type: string) => ({ main: '主线', subplot: '支线', character: '人物弧', mystery: '谜团', romance: '感情线', framework: '叙事框架' }[type] || type)

  const dirty = Boolean(activeOutline && outlineDraft !== activeOutline.content)
  const busy = initializing || generating || refining || Boolean(pending)
  const locked = writingBook || busy || dirty || treeEditing || outlineEditing
  return <div className="plot-page">
    {bootstrap && <div className="creation-notice" role={bootstrap.retry ? 'alert' : 'status'}>
      {initializing && <Loader2 className="spin" size={16} />}{bootstrap.message}
      {bootstrap.retry && <Button variant="secondary" onClick={bootstrap.retry}>重试生成世界观与故事线</Button>}
      {!initializing && <Button variant="ghost" onClick={dismissBootstrap}>关闭</Button>}
    </div>}
    <nav className="outline-tabs" aria-label="大纲与故事线">
      {Object.entries({ tree: '大纲拆分', ledger: '伏笔台账与故事线', timeline: '事件时间轴' }).map(([id, label]) =>
        <button key={id} aria-pressed={tab === id} disabled={locked && tab !== id} onClick={() => setTab(id)}>{label}</button>)}
    </nav>
    {tab !== 'timeline' && <PlanningRules chapterCount={tab === 'tree' ? chapters.length : undefined} />}
    {tab === 'tree' && <>
      <BookPipeline outlines={outlines} volumes={volumes} chapters={chapters} disabled={locked}
        setRunning={setWritingBook} refresh={load} openStudio={id => navigate('/write?chapterId=' + encodeURIComponent(id))}
        onSaved={(chapter, words) => setChapters(rows => rows.map(c => c.id === chapter.id ? { ...c, word_count: words } : c))} />
      <section className="surface outline-workbench">
        <header>
          <div><span className="level-number">01</span><h2>全书总大纲</h2>
            {activeOutline && <select aria-label="大纲版本" className="input outline-version" disabled={locked}
              value={activeOutline.id} onChange={e => { setSelectedOutlineId(e.target.value); setOutlineEditing(false) }}>
              {outlines.map(item => <option key={item.id} value={item.id}>v{item.version} · {item.title}
                {item.status === 'current' ? '（当前）' : item.status === 'candidate' ? '（候选）' : '（历史）'}</option>)}
            </select>}
          </div>
          <div>
            <Button variant="secondary" onClick={generateOutline} disabled={locked}>{generating ? '正在生成…' : activeOutline ? '重新生成大纲' : '一键生成全书大纲'}</Button>
            <Button variant="secondary" onClick={() => split()} disabled={locked || activeOutline?.status !== 'current'}>
              {pending === 'book' ? '正在拆分…' : '一键拆分为分卷细纲'}
            </Button>
            <Button onClick={() => split(true)} disabled={locked || activeOutline?.status !== 'current'}>
              {pending === 'full' ? '正在逐卷拆分…' : '一键拆分全书至逐章细纲'}
            </Button>
            {busy && <Button variant="secondary" onClick={activity.pause}>暂停并重新编辑</Button>}
          </div>
        </header>
        {generating && <LoadingState label="正在判断故事形态并搭建完整大纲" />}
        {activeOutline ? <>
          <div className="outline-document">
            {outlineEditing ? <Textarea aria-label="全书大纲内容" rows={9} value={outlineDraft}
              onChange={e => setOutlineDraft(e.target.value)} /> : <MarkdownLike text={outlineDraft} />}
          </div>
          <div className="book-tools">
            {outlineEditing ? <>
              <Button onClick={saveOutline} disabled={!outlineDraft.trim() || !dirty}><Save size={14} />保存本版</Button>
              <Button variant="ghost" onClick={() => { setOutlineDraft(activeOutline.content); setOutlineEditing(false) }}>取消</Button>
            </> : <Button variant="ghost" disabled={locked} onClick={() => setOutlineEditing(true)}><Edit3 size={14} />编辑大纲</Button>}
            {activeOutline.status !== 'current' && <Button onClick={makeCurrent} disabled={locked}><Check size={14} />采用此版本</Button>}
            <Button variant="ghost" disabled={locked} onClick={() => setDirectionWorkshopOpen(true)}>分步剧情工坊…</Button>
            <Button variant="ghost" onClick={openGuide} disabled={locked}><Compass size={15} />分步创作向导</Button>
          </div>
          <details className="book-refine"><summary>用 AI 修订为新版本</summary>
            <Textarea rows={3} disabled={refining} value={outlineInstruction} onChange={e => setOutlineInstruction(e.target.value)} placeholder="描述要补全、扩写或替换的内容…" />
            <Button onClick={refineOutline} disabled={locked || !outlineInstruction.trim()}>{refining ? '正在修订…' : '生成修订版本'}</Button>
          </details>
        </> : !generating && !initializing && <div className="outline-empty">
          <div><strong>从故事梗概开始</strong><p>{project?.premise?.slice(0, 240) || '先写下故事的起点、转折与结局，或让 AI 生成第一版。'}</p></div>
          <Button variant="secondary" onClick={handwriteOutline} disabled={locked}><PenLine size={15} />手写第一版</Button>
          <Button variant="ghost" disabled={locked} onClick={() => setDirectionWorkshopOpen(true)}>分步剧情工坊…</Button>
          <Button variant="ghost" onClick={openGuide} disabled={locked}><Compass size={15} />分步创作向导</Button>
        </div>}
      </section>
      {notice && <div role="status" className="creation-notice">{notice}<Button variant="ghost" onClick={() => setNotice('')}>关闭</Button></div>}
      {activeOutline && activeOutline.status !== 'current' && <p>正在预览其他版本。下方是项目现有分卷，采用此版本后可继续拆分。</p>}
      <OutlineTree volumes={volumes} chapters={chapters} beats={beats} lines={data.plotlines} projectId={projectId}
        busy={writingBook || (busy && pending !== 'queue') || dirty || outlineEditing || Boolean(activeOutline && activeOutline.status !== 'current')} queueing={pending === 'queue'} splits={splits} cancelQueued={cancelQueued} refresh={load}
        split={enqueue} editing={treeEditing} setEditing={setTreeEditing} />
    </>}
    {tab === 'ledger' && <StorylineStudio />}
    {tab === 'timeline' && <>
    <section className="plotline-strip"><div className="section-heading"><div><h2>剧情线</h2><p>主线、支线、阶段目标与人物弧可以并存和更替</p></div><div className="section-actions"><Button variant="secondary" onClick={analyzeManuscript} disabled={analyzing}>{analyzing ? <Loader2 className="spin" size={15} /> : <RefreshCw size={15} />} {analyzing ? '正在同步…' : '从文稿同步'}</Button><Button variant="secondary" onClick={() => setPlotOpen(true)}><Plus size={15} /> 新建剧情线</Button></div></div>{analyzing && <LoadingState label="正在分批提取事件、剧情线与事实摘要" />}{analysisNotice && <p className="analysis-notice">{analysisNotice}</p>}<div className="plotline-cards">{data.plotlines.map((plot) => <article key={plot.id} style={{ '--plot-color': plot.color } as React.CSSProperties}><div><GitBranch size={17} /><Badge tone={plot.status === 'candidate' ? 'amber' : 'neutral'}>{plot.status === 'candidate' ? '候选' : typeLabel(plot.type)}</Badge></div><PlotlineDraft line={plot} events={data.events} beats={beats} chapters={chapters} clues={data.foreshadowing} refresh={load} /><span>{data.events.filter((event) => event.plotline_id === plot.id).length} 个事件</span></article>)}</div></section>

    <div className="plot-toolbar"><div className="segmented"><button className={view === 'timeline' ? 'active' : ''} onClick={() => setView('timeline')}><CalendarClock size={15} /> 时间轴</button><button className={view === 'lanes' ? 'active' : ''} onClick={() => setView('lanes')}><Rows3 size={15} /> 多轨线</button><button className={view === 'board' ? 'active' : ''} onClick={() => setView('board')}><CircleDot size={15} /> 状态看板</button></div><div><Button variant="secondary" onClick={() => setEventOpen(true)}><Plus size={15} /> 添加事件</Button></div></div>
    <div className="plot-content-grid">
      <section className="surface event-surface">{view === 'timeline' ? <div className="timeline">{data.events.map((event, index) => { const plot = data.plotlines.find((item) => item.id === event.plotline_id); return <article key={event.id}><div className="timeline-axis"><span>{index + 1}</span><i /></div><div className="event-card"><header><div><Badge tone={event.status === 'written' ? 'teal' : 'amber'}>{event.status === 'written' ? '已写' : '计划'}</Badge>{plot && <span className="plot-tag" style={{ color: plot.color }}>{plot.name}</span>}</div><time>{event.story_time || '时间待定'}</time></header><h3>{event.title}</h3><p>{event.summary || '暂无事件摘要。'}</p><footer>{event.location && <span>{event.location}</span>}<span>{event.participants.length} 名参与者</span></footer></div></article> })}</div> : view === 'lanes' ? (() => {
            // 甘特式布局：以全部事件 narrative_order 为主时间轴刻度（主线事件即刻度锚点）。
            // 主线固定首行；支线每线一行，事件按全局序号对位到主轴；同一支线内
            // 序号跨度形成连续段（bar），相邻段之间自动留白显示并行/休眠。
            const sortedEvents = [...data.events].sort((a, b) => a.narrative_order - b.narrative_order)
            const orders = sortedEvents.map((event) => event.narrative_order)
            const minOrder = Math.min(...orders), maxOrder = Math.max(...orders)
            const span = Math.max(1, maxOrder - minOrder + 1)
            const colOf = (order: number) => ((order - minOrder) / span) * 100
            const mainPlot = data.plotlines.find((item) => item.type === 'main')
            const mainEvents = sortedEvents.filter((event) => event.plotline_id === mainPlot?.id)
            const subLines = data.plotlines.filter((item) => item.id !== mainPlot?.id && sortedEvents.some((event) => event.plotline_id === item.id))
            const unassigned = sortedEvents.filter((event) => !event.plotline_id)
            const barSegments = (events: typeof sortedEvents) => {
              const segments: Array<{ from: number; to: number; events: typeof sortedEvents }> = []
              for (const event of [...events].sort((a, b) => a.narrative_order - b.narrative_order)) {
                const last = segments[segments.length - 1]
                if (last && event.narrative_order - last.to <= 4) { last.to = event.narrative_order; last.events.push(event) }
                else segments.push({ from: event.narrative_order, to: event.narrative_order, events: [event] })
              }
              return segments
            }
            return <div className="gantt-scroll"><div className="gantt-plot" style={{ minWidth: `${Math.max(24, Math.min(span, 120)) * 64}px` }}>
              <div className="gantt-axis">{Array.from({ length: Math.min(span, 40) }, (_, index) => {
                const order = minOrder + Math.round((index / Math.max(1, Math.min(span, 40) - 1)) * (span - 1))
                return <span key={index} style={{ left: `${colOf(order)}%` }}>{order}</span>
              })}</div>
              <div className="gantt-row gantt-main">
                <header style={{ borderColor: mainPlot?.color || '#14746f' }}><strong>{mainPlot?.name || '主线'}</strong><span>{mainEvents.length} 锚点</span></header>
                <div className="gantt-track">{barSegments(mainEvents).map((segment, index) => <div key={index} className="gantt-bar" style={{ left: `${colOf(segment.from)}%`, width: `${Math.max(3.4, colOf(segment.to) - colOf(segment.from) + 3.4)}%` }} title={segment.events.map((event) => event.title).join(' / ')}>
                  <i style={{ background: mainPlot?.color || '#14746f' }} />
                  <em>{segment.events[0].title}{segment.events.length > 1 ? ` +${segment.events.length - 1}` : ''}</em>
                  {segment.events.map((event) => <b key={event.id} style={{ left: `${((event.narrative_order - segment.from) / Math.max(1, segment.to - segment.from)) * 100}%` }} title={`${event.story_time || `#${event.narrative_order}`} ${event.title}`} />)}
                </div>)}</div>
              </div>
              {subLines.map((plotline) => { const events = sortedEvents.filter((event) => event.plotline_id === plotline.id); return <div key={plotline.id} className="gantt-row"><header style={{ borderColor: plotline.color }}><strong>{plotline.name}</strong><span>{events.length} 节点</span></header><div className="gantt-track">{barSegments(events).map((segment, index) => <div key={index} className="gantt-bar sub" style={{ left: `${colOf(segment.from)}%`, width: `${Math.max(3.4, colOf(segment.to) - colOf(segment.from) + 3.4)}%` }} title={segment.events.map((event) => event.title).join(' / ')}>
                <i style={{ background: plotline.color }} />
                <em>{segment.events[0].title}{segment.events.length > 1 ? ` +${segment.events.length - 1}` : ''}</em>
              </div>)}</div></div> })}
              {unassigned.length > 0 && <div className="gantt-row"><header style={{ borderColor: '#89918f' }}><strong>未归线事件</strong><span>{unassigned.length} 节点</span></header><div className="gantt-track">{unassigned.map((event) => <div key={event.id} className="gantt-dot" style={{ left: `${colOf(event.narrative_order)}%` }} title={event.title} />)}</div></div>}
            </div></div>
          })() : <div className="event-board">{['planned', 'written', 'revealed'].map((status) => <div key={status}><header>{status === 'planned' ? '计划中' : status === 'written' ? '已写入' : '已揭示'} <span>{data.events.filter((event) => event.status === status).length}</span></header>{data.events.filter((event) => event.status === status).map((event) => <article key={event.id}><strong>{event.title}</strong><p>{event.summary}</p></article>)}</div>)}</div>}</section>
      <aside className="plot-side"><section className="surface foreshadow-panel"><header><div><Flag size={17} /><h3>伏笔与承诺</h3></div><Badge tone="amber">{data.foreshadowing.filter((item) => item.status !== 'resolved').length} 待回收</Badge></header>{data.foreshadowing.map((item) => <article key={item.id}><div><span className={`foreshadow-status ${item.status}`} /><strong>{item.title}</strong></div><p>{item.notes}</p><small>{item.status === 'developing' ? '正在强化' : item.status === 'resolved' ? '已回收' : '等待回收'}</small></article>)}</section></aside>
    </div>

    </>}
    {eventOpen && <Modal title="添加剧情事件" onClose={() => setEventOpen(false)} footer={<><Button variant="ghost" onClick={() => setEventOpen(false)}>取消</Button><Button onClick={addEvent} disabled={!eventForm.title.trim()}>添加事件</Button></>}><div className="form-grid two"><Field label="事件名称"><Input value={eventForm.title} onChange={(e) => setEventForm({ ...eventForm, title: e.target.value })} /></Field><Field label="故事时间"><Input value={eventForm.storyTime} onChange={(e) => setEventForm({ ...eventForm, storyTime: e.target.value })} placeholder="例如：霜潮月·初五" /></Field><Field label="所属剧情线"><select className="input" value={eventForm.plotlineId} onChange={(e) => setEventForm({ ...eventForm, plotlineId: e.target.value })}><option value="">未绑定</option>{data.plotlines.map((plot) => <option key={plot.id} value={plot.id}>{plot.name}</option>)}</select></Field><Field label="地点"><Input value={eventForm.location} onChange={(e) => setEventForm({ ...eventForm, location: e.target.value })} /></Field><Field label="事件摘要"><Textarea rows={4} value={eventForm.summary} onChange={(e) => setEventForm({ ...eventForm, summary: e.target.value })} /></Field></div></Modal>}
    {plotOpen && <Modal title="新建剧情线" onClose={() => setPlotOpen(false)} footer={<><Button variant="ghost" onClick={() => setPlotOpen(false)}>取消</Button><Button onClick={addPlotline} disabled={!plotForm.name.trim()}>创建</Button></>}><div className="form-grid"><Field label="名称"><Input value={plotForm.name} onChange={(e) => setPlotForm({ ...plotForm, name: e.target.value })} /></Field><Field label="类型"><select className="input" value={plotForm.type} onChange={(e) => setPlotForm({ ...plotForm, type: e.target.value })}><option value="main">主线</option><option value="subplot">支线</option><option value="character">人物弧</option><option value="mystery">谜团</option><option value="romance">感情线</option><option value="framework">阶段框架</option></select></Field><Field label="核心问题"><Textarea rows={4} value={plotForm.summary} onChange={(e) => setPlotForm({ ...plotForm, summary: e.target.value })} /></Field></div></Modal>}

    {directionWorkshopOpen && <PlotWorkshop chapters={chapters} close={() => setDirectionWorkshopOpen(false)}
      saved={message => {
        setDirectionWorkshopOpen(false)
        setNotice(message)
        void Promise.all([load(), reloadProjects()]).catch(reportError)
      }} />}
    {guideOpen && <Modal title="五步创作向导" onClose={closeGuide} footer={<>
      {guideAction === 'outline' && <Button onClick={activity.pause}>暂停并重新编辑</Button>}
      {guideError && <p role="alert" className="form-error guide-alert">{guideError}</p>}
      <Button variant="ghost" onClick={closeGuide} disabled={guideAction === 'save'}>{guideGenerating && guideAction !== 'save' ? '取消生成并关闭' : '关闭'}</Button>
      {!guideResult && guideStep > 0 && <Button variant="secondary" disabled={guideGenerating} onClick={() => goToStep(guideStep - 1)}><ChevronLeft size={14} /> 上一步</Button>}
      {!guideResult && guideStep < guideSteps.length - 1 && <Button disabled={guideGenerating} onClick={() => goToStep(guideStep + 1)}>下一步 <ChevronRight size={14} /></Button>}
      {guideStep === guideSteps.length - 1 && <Button onClick={generateGuide} disabled={guideGenerating}>
        {guideAction === 'outline' ? <Loader2 className="spin" size={15} /> : <Sparkles size={15} />}
        {guideAction === 'outline' ? '正在生成并核验大纲…' : guideResult ? '重新生成' : '一键生成完整大纲'}
      </Button>}
      {guideResult && <Button onClick={adoptGuide} disabled={guideGenerating}><Check size={15} /> {guideAction === 'save' ? '正在采纳…' : '一键写入全书大纲'}</Button>}
    </>}>
      <div className="creative-guide">
        <nav className="guide-progress">{guideSteps.map((step, index) =>
          <button key={step.title} disabled={guideGenerating} className={`${index === guideStep ? 'active' : ''} ${index < guideStep ? 'done' : ''}`} aria-current={index === guideStep ? 'step' : undefined} onClick={() => goToStep(index)}>
            <span>{index < guideStep ? <Check size={12} /> : index + 1}</span><strong>{step.title}</strong>
          </button>)}</nav>
        {guideAction === 'outline' ? <LoadingState label="正在整理五步构思并检查全书大纲…" />
          : guideResult ? <section className="guide-final"><header><div><strong>完整创作方案</strong><p>先作为候选审阅，采纳后进入大纲版本管理。</p></div><Badge tone="amber">尚未采纳</Badge></header><MarkdownLike text={guideResult.output} /><CopyCandidate text={guideResult.output} /></section>
          : <GuideStage guideStep={guideStep} guide={guide} setGuide={setGuide} suggestion={suggestion}
              generating={guideAction === 'step'} autocomplete={autocompleteStep} pause={activity.pause}
              discard={() => { setSuggestion(undefined); setGuideError('') }}
              adopt={() => {
                setGuide(current => adoptSuggestion(current, guideSteps[guideStep].field, suggestion))
                setSuggestion(undefined)
              }} />}
      </div>
    </Modal>}
  </div>
}

function GuideStage({ guideStep, guide, setGuide, suggestion, generating, autocomplete, pause, discard, adopt }: {
  guideStep: number
  guide: typeof initialGuide
  setGuide: (value: typeof initialGuide) => void
  suggestion?: Suggestion
  pause: () => void
  discard: () => void
  adopt: () => void
  generating: boolean
  autocomplete: () => void
}) {
  const reviewBox = useRef<HTMLElement>(null)
  const primary = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    reviewBox.current?.scrollIntoView({ block: 'nearest' })
  }, [generating, suggestion?.ready])
  const review = suggestion ? <section ref={reviewBox} className="guide-suggestion" aria-label="AI 建议输出框">
    <header><strong>AI 建议输出框</strong>
      <span role="status">{generating ? <><Loader2 size={14} className="spin" />正在生成…</> : suggestion.ready ? '待审阅' : '未完成，请换一版'}</span>
    </header>
    {suggestion.text ? <pre>{suggestion.text}</pre> : generating && <div className="skeleton" />}
    <div className="button-row">
      {generating ? <Button variant="secondary" onClick={pause}>暂停</Button> : <>
        <Button variant="ghost" onClick={discard}>弃用</Button>
        <Button variant="secondary" onClick={autocomplete}>换一版</Button>
        <Button disabled={!suggestion.ready} onClick={() => { adopt(); primary.current?.focus() }}>↑ 采纳填入上方输入框</Button>
      </>}
    </div>
  </section> : <div className="guide-ai">
    <p>先审阅建议，采纳后再填入「{guideSteps[guideStep].label}」。</p>
    <Button variant="secondary" onClick={autocomplete} disabled={generating}>AI 补全本步</Button>
  </div>
  const step = guideSteps[guideStep]
  const hints = [
    '一段话即可，AI 会保留已有设定并补充细节',
    '可以是人物、群体、地点、案件、时代或反复出现的问题',
    '写出旧目标失效、新目标接管或多线互相接力的方式',
    '人物对立、制度、环境、时间、资源和信息差都可以成为阻力',
    '可选择汇流、接力完成、循环闭合、主题回答或开放延展',
  ]
  const field = (name: Exclude<keyof typeof guide, 'mode'>, label: string, hint: string) =>
    <Field label={label} hint={hint}><Textarea ref={name === step.field ? primary : undefined} readOnly={generating} rows={4} value={guide[name]}
      onChange={event => setGuide({ ...guide, [name]: event.target.value })} /></Field>

  return <div className="guide-stage">
    <header><span>第 {guideStep + 1} 步</span><h3>{step.title}</h3><p>{step.text}</p></header>
    {guideStep === 0 && <div className="story-mode-grid">{storyModes.map(item =>
      <button key={item.value} disabled={generating} aria-pressed={guide.mode === item.value}
        className={guide.mode === item.value ? 'active' : ''} onClick={() => setGuide({ ...guide, mode: item.value })}>
        <strong>{item.label}</strong><span>{item.text}</span>
      </button>)}</div>}
    {field(step.field, step.label, hints[guideStep])}
    {review}
    {guideStep === 1 && <div className="guide-grid">
      {field('promise', '读者承诺', '读者持续翻页，是为了获得哪类体验或答案？')}
      {field('continuity', '连续性支点', '当主线或主角变化时，什么让故事仍像同一部小说？')}
    </div>}
    {guideStep === 2 && field('rhythm', '组织节奏', '按卷、阶段、案件、地点、视角轮换或时间周期')}
    {guideStep === 3 && field('stakes', '代价与风险', '每一阶段结束后，哪些状态必须不可逆地改变？')}
    {guideStep === 4 && field('constraints', '不可违背的约束', '例如不设终极反派、不揭示全部真相、每卷更换视角')}
  </div>
}
