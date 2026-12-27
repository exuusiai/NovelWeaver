import { chapterGoal } from '../../shared/prose'
import { ScriptPreview } from './Screenplay'
import { useActivity } from '../activity-context'
import { CopyCandidate, type NewChapterTarget } from './WriteCandidate'
import { useEffect, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react'
import { AlertTriangle, Check, Eye, Loader2, ShieldCheck, Sparkles } from 'lucide-react'
import { commitProse, post, streamEvents } from '../api'
import type { Chapter, FormatType, StoryBeat } from '../types'
import { Badge, Button, Field, Textarea } from './ui'
import type { ArbiterClass, HarnessDiagnostics, ReaderComparisonResult as Comparison, ReaderState } from '../../shared/writer-reader'

type ReaderReview = { readerState: ReaderState; comparison: Comparison }

interface ScoutReport {
  directHits: number
  multiHopHits: number
  activeFacts: number
  foreshadowingCount: number
  parallelMs: number
}

const phases = {
  scouting: [0, '正在检索前文、事实与伏笔'],
  drafting: [1, '正在撰写正文'],
  rewriting: [1, '正在根据检查结果修订'],
  guarding: [2, '正在核对事实与保密边界'],
  reader_sim: [3, '正在模拟首次阅读'],
  comparing: [3, '正在比对读者反应'],
  ready: [4, '检验完成'],
} as const

export type SceneGuard = { passed: boolean; issues?: Array<{ type: string; severity: string; message: string; excerpt?: string }> }

export type SceneEvent =
  | { type: 'stage'; stage: keyof typeof phases; message: string; elapsedMs: number }
  | { type: 'scout_report'; data: ScoutReport }
  | { type: 'reset' }
  | { type: 'delta'; text: string; attempt: number }
  | { type: 'adoptable'; prose: string; elapsedMs: number }
  | { type: 'guard'; data: Required<SceneGuard> }
  | { type: 'reader'; data: ReaderReview }
  | { type: 'done'; result: { diagnostics?: HarnessDiagnostics; attempts?: number; exitLevel?: Comparison['exitLevel']; guard: SceneGuard; prose: string; elapsedMs: number; readerState: ReaderState | null; comparison: Comparison | null } }

interface Props {
  prepare: () => Promise<Chapter | null>
  projectId: string
  chapter: Chapter | null
  finale?: boolean
  formatType: FormatType
  beat?: StoryBeat
  newChapter: NewChapterTarget
  ref: Ref<{ generate: () => void }>
  hasNext: boolean
  autoWrite: boolean
  setAutoWrite: (value: boolean) => void
  initialSecret?: string
  onRead: () => void
  revise: (goal: string) => void
  onCommitted: (advance: boolean) => Promise<void>
}

const VERDICT_LABEL: Record<string, string> = {
  match: '符合预期',
  clue_too_weak: '暗示偏弱',
  spoiled: '疑似泄密',
  confused: '读者困惑',
  goal_conflict: '目标冲突（需调故事线）',
}

export function SuperAgentCopilot({ ref, projectId, chapter, finale, formatType, beat, newChapter, prepare, onCommitted,
  hasNext, autoWrite, setAutoWrite, initialSecret, onRead, revise }: Props) {
  const isScript = formatType === 'screenplay' || formatType === 'game_script'
  const scriptLabel = formatType === 'game_script' ? '文案' : '剧本'
  const activeBeatId = beat?.id
  const [customGoal, setGoal] = useState<string>()
  const goal = customGoal ?? (chapter ? chapterGoal(chapter, beat) : '')
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const [canWriteText, setCanWriteText] = useState('')
  const [secretText, setSecretText] = useState(initialSecret ?? '')
  const [shouldNoticeText, setShouldNoticeText] = useState('')
  const [mustNotKnowText, setMustNotKnowText] = useState('')
  const [useStrongWriter, setUseStrongWriter] = useState(false)
  const [strictReader, setStrictReader] = useState(false)
  const edited = useRef(false)
  const [skipReader, setSkipReader] = useState(false)

  const [running, setRunning] = useState(false)
  const [phase, setPhase] = useState(-1)
  const [stageMsg, setStageMsg] = useState('')
  const [elapsedMs, setElapsedMs] = useState(0)
  const [harness, setHarness] = useState<HarnessDiagnostics>()
  const [scout, setScout] = useState<ScoutReport | null>(null)
  const [streamedProse, setStreamedProse] = useState('')
  const [guardPassed, setGuardPassed] = useState<boolean | null>(null)
  const [guardIssues, setGuardIssues] = useState<Array<{ type: string; severity: string; message: string }>>([])
  const [readerState, setReaderState] = useState<ReaderState | null>(null)
  const earlySave = useRef<{ chapterId: string; chapterRevision: number; prose: string } | null>(null)
  const [comparison, setComparison] = useState<Comparison | null>(null)
  const [error, setError] = useState('')
  const [committing, setCommitting] = useState(false)
  const [commitNotice, setCommitNotice] = useState('')
  const request = useRef<AbortController | null>(null)
  const generatedFrom = useRef<{ content: string; beatId?: string } | null>(null)
  const [ready, setReady] = useState(false)
  // A new-chapter write switches editors. Finish any already requested blind review
  // against its saved revision even when that switch unmounts this copilot.
  const latestReader = useRef<ReaderState | null>(null)
  const activity = useActivity()
  const [paused, setPaused] = useState(false)
  const [editScript, setEditScript] = useState(false)
  const attachLateReview = () => {
    const receipt = earlySave.current
    const review = latestReader.current
    if (!receipt || !review) return
    earlySave.current = null
    const scene = request.current
    void post<{ attached: boolean }>('/api/v2/super-agent/reader-snapshot', {
      projectId, beatId: activeBeatId, ...receipt, readerState: review,
    }).then(({ attached }) => {
      if (attached && scene === request.current) setCommitNotice('正文已保存，读者快照已补入记忆。可从历史版本恢复。')
    }).catch(() => {
      if (scene === request.current) setError('正文已保存，读者快照保存失败。')
    })
  }
  useEffect(() => {
    if (!beat) return
    try { setCanWriteText((JSON.parse(beat.can_write || '[]') as string[]).join('\n')) } catch { /* legacy data */ }
    try { setSecretText((JSON.parse(beat.secret_constraints || '[]') as string[]).join('\n')) } catch { /* legacy data */ }
    try {
      const eff = JSON.parse(beat.target_reader_effect || '{}') as { shouldNotice?: string[]; mustNotKnow?: string[] }
      setShouldNoticeText((eff.shouldNotice || []).join('\n'))
      setMustNotKnowText((eff.mustNotKnow || []).join('\n'))
    } catch { /* legacy data */ }
  }, [activeBeatId])

  const splitLines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean)

  const goalInput = useRef<HTMLTextAreaElement>(null)
  const [reading, setReading] = useState(false)
  const [readError, setReadError] = useState('')
  const [draftReview, setDraftReview] = useState<ReaderReview & { prose: string }>()
  const prose = (finale ? chapter?.content.slice(-6000) : chapter?.content.slice(0, 6000)) ?? ''
  const readDraft = () => activity.run(async controller => {
    setReading(true)
    setReadError('')
    try {
      const result = await post<ReaderReview>('/api/v2/super-agent/read-draft', {
        projectId, chapterId: chapter?.id, prose, goal, secretConstraints: splitLines(secretText),
        targetReaderEffect: { shouldNotice: splitLines(shouldNoticeText), mustNotKnow: splitLines(mustNotKnowText) },
      }, controller.signal)
      setDraftReview({ ...result, prose })
      onRead()
    } catch (cause) {
      if (!controller.signal.aborted) setReadError((cause as Error).message)
    } finally { setReading(false) }
  })

  useImperativeHandle(ref, () => ({ generate: runScene }))
  const runScene = async () => {
    if (!projectId || !chapter || running || reading || committing) return
    if (ready && streamedProse.trim() && !window.confirm('换一版将替换当前尚未采纳的候选，继续吗？')) return
    await activity.run(writeScene)
  }
  const writeScene = async (controller: AbortController) => {
    request.current = controller
    generatedFrom.current = null
    setPaused(false)
    setEditScript(false)
    earlySave.current = null
    latestReader.current = null
    setGuardPassed(null)
    edited.current = false
    let released = false
    setReady(false)
    setRunning(true)
    setError('')
    setCommitNotice('')
    setScout(null)
    setHarness(undefined)
    if (!paused) setStreamedProse('')
    setGuardIssues([])
    setReaderState(null)
    setComparison(null)
    setPhase(0)
    setElapsedMs(0)
    setStageMsg('正在准备本章资料…')

    try {
      const source = await prepare()
      if (!source || source.id !== chapter?.id) throw new Error('请先保存当前章节。')
      const release = async (prose: string, review: ReaderState | null) => {
        released = true
        generatedFrom.current = { content: source.content, beatId: activeBeatId }
        setStreamedProse(prose)
        setReady(true)
        if (autoWrite && !source.content.trim() && mounted.current && !controller.signal.aborted) {
          await commit('append', hasNext, { prose, review })
        }
      }
      const body = {
        projectId,
        chapterId: chapter?.id,
        beatId: activeBeatId || undefined,
        goal: (customGoal?.trim() || chapterGoal(source, beat)) +
          (paused && streamedProse.trim() ? '\n请参考以下暂停后编辑的片段，重新生成完整一场：\n' + streamedProse : ''),
        formatType,
        targetWords: source.target_words,
        povName: chapter?.pov || undefined,
        storyTick: chapter?.story_tick ?? undefined,
        canWrite: splitLines(canWriteText),
        secretConstraints: splitLines(secretText),
        targetReaderEffect: {
          shouldNotice: splitLines(shouldNoticeText),
          mustNotKnow: splitLines(mustNotKnowText),
        },
        useStrongWriter,
        skipReader, strictReader,
        maxRevisions: 2,
      }
      let lastAttempt = paused ? -1 : 1
      for await (const ev of streamEvents<SceneEvent>('/api/v2/super-agent/scene-stream', body, controller.signal, 660000)) {
        controller.signal.throwIfAborted()
        if (edited.current) continue
        if (ev.type === 'stage') {
          const [index, label] = phases[ev.stage]
          setPhase(index)
          setStageMsg(ev.stage === 'ready' ? ev.message : label)
          if (ev.stage === 'rewriting') {
            setGuardPassed(null)
            setGuardIssues([])
            setComparison(null)
            setReaderState(null)
          }
          setElapsedMs(ev.elapsedMs || 0)
        } else if (ev.type === 'scout_report') {
          setScout(ev.data)
        } else if (ev.type === 'reset') {
          setStreamedProse('')
          setStageMsg('正文被截断，已增加生成长度，正在重写…')
        } else if (ev.type === 'delta') {
          if (ev.attempt !== lastAttempt) {
            lastAttempt = ev.attempt
            setStreamedProse(ev.text)
          } else {
            setStreamedProse((prev) => prev + ev.text)
          }
        } else if (ev.type === 'guard') {
          setGuardPassed(ev.data.passed)
          setGuardIssues(ev.data.issues || [])
        } else if (ev.type === 'adoptable') {
          setElapsedMs(ev.elapsedMs)
          if (ev.prose.trim() && !released) await release(ev.prose, null)
        } else if (ev.type === 'reader') {
          onRead()
          latestReader.current = ev.data.readerState
          attachLateReview()
          setReaderState(ev.data.readerState)
          setComparison(ev.data.comparison)
        } else if (ev.type === 'done') {
          if (!ev.result.prose?.trim()) throw new Error('未收到完整正文。')
          if (!released) setStreamedProse(ev.result.prose)
          setHarness(ev.result.diagnostics)
          setElapsedMs(ev.result.elapsedMs)
          setGuardPassed(ev.result.guard.passed)
          if (!ev.result.guard.passed) setPhase(2)
          else if (ev.result.comparison && !ev.result.comparison.passed) setPhase(3)
          latestReader.current = ev.result.readerState
          attachLateReview()
          setReaderState(ev.result.readerState)
          setComparison(ev.result.comparison)
          if (!released && ev.result.guard.passed && (!strictReader || ev.result.comparison?.passed)) {
            await release(ev.result.prose, ev.result.readerState)
          }
        }
      }
    } catch (caught) {
      setStageMsg('')
      if (released) {
        if (!edited.current) setError(controller.signal.aborted ? '盲测已取消，正文已保留。' : '盲测未完成，正文已保留。' + (caught as Error).message)
        return
      }
      if (controller.signal.aborted) {
        setPaused(true)
        setEditScript(true)
        setGuardPassed(null)
        setStageMsg('已暂停。可修改目标与片段，重新生成完整候选。')
      } else {
        setGuardPassed(false)
        setError((caught as Error).message)
      }
    } finally {
      setRunning(false)
    }
  }

  const commit = async (mode: 'append' | 'replace' | 'new', advance = false,
    automatic?: { prose: string; review: ReaderState | null }) => {
    const prose = automatic?.prose ?? streamedProse
    const review = automatic ? automatic.review : readerState
    if ((!automatic && !ready) || !prose.trim()) return
    if (mode === 'replace' && chapter?.content && !window.confirm('确定用候选替换本章全部正文？当前版本将保留在历史中。')) return
    setError('')
    setCommitting(true)
    setCommitNotice('')
    try {
      const source = await prepare()
      if (!source || source.id !== chapter?.id) throw new Error('章节已切换，采纳已中止。')
      if (generatedFrom.current?.beatId !== activeBeatId) throw new Error('节拍已切换，请重新生成。')
      if (automatic && (source.content.trim() || !mounted.current || request.current?.signal.aborted)) {
        setCommitNotice('已保留候选，未自动写入。')
        return
      }
      if (!automatic && generatedFrom.current?.content !== source.content && !window.confirm('生成后正文已修改。仍要把这份候选应用到最新版本吗？')) return
      if (mode === 'new') {
        const row = await newChapter.write(source, streamedProse, readerState)
        if (!readerState && !edited.current && running) {
          earlySave.current = { chapterId: row.id, chapterRevision: row.revision, prose: streamedProse }
          attachLateReview()
        }
        setReady(false)
        setCommitNotice(`已写入「${row.title}」。`)
        return
      }
      const receipt = await commitProse({
        formatType,
        baseRevision: source.revision,
        projectId,
        chapterId: chapter?.id,
        beatId: activeBeatId || undefined,
        prose,
        mode,
        readerState: review,
      })
      if (!review && !edited.current && (running || automatic)) {
        earlySave.current = { chapterId: source.id, chapterRevision: receipt.chapterRevision, prose }
        attachLateReview()
      }
      setReady(false)
      const action = mode === 'append' ? '已追加到正文' : '已替换当前正文'
      setCommitNotice(action + (review ? '，已更新读者快照和记忆，可从历史版本恢复。' : '，已更新记忆，可从历史版本恢复。'))
      await onCommitted(advance)
    } catch (caught) {
      setError((caught as Error).message)
    } finally {
      setCommitting(false)
    }
  }

  const diagnostics = <>
    {!readerState && comparison?.arbiterClass && <ArbiterVerdict comparison={comparison} />}
    {harness && <HarnessDetails data={harness} />}
    {(streamedProse || ready) && <div className="sa-guard-status" role="status">
      <ShieldCheck size={16} />规则与防泄密检查
      <Badge tone={guardPassed === null ? 'neutral' : guardPassed ? 'teal' : 'red'}>
        {paused ? '草稿未核验' : edited.current ? '已编辑，需复核' : guardPassed === null ? '检查中' : guardPassed ? '已通过' : '未通过'}
      </Badge>
    </div>}
    {guardIssues.length > 0 && (
      <div className="sa-guard-box">
        <strong><AlertTriangle size={13} /> 规则与防泄密初检提示</strong>
        {guardIssues.map((issue, idx) => (
          <p key={idx} className={issue.severity === 'hard' ? 'hard' : 'soft'}>{issue.message}</p>
        ))}
      </div>
    )}

    {scout && (
      <div className="sa-scout-pills">
        <Badge tone="teal">并行取证 {scout.parallelMs}ms</Badge>
        <Badge>直搜 {scout.directHits}</Badge>
        <Badge>关联线索 {scout.multiHopHits}</Badge>
        <Badge>有效事实 {scout.activeFacts}</Badge>
        <Badge>伏笔 {scout.foreshadowingCount}</Badge>
      </div>
    )}
  </>
  const canCommit = ready && !committing && chapter && streamedProse.trim()
  return (
    <div className="sa-copilot">
      {chapter?.content.trim() && !running && <>
        <div className="draft-reader">
          <span>{chapter.content.length > 6000 ? (finale ? '试读末 6000 字' : '试读前 6000 字') : '只读本章正文'} · 不看大纲与秘密</span>
          {reading ? <Button variant="ghost" onClick={activity.pause}>取消试读</Button> :
            <Button onClick={readDraft} disabled={committing}><Eye size={15} />{draftReview ? '重新盲读' : '让 AI 当一次读者'}</Button>}
        </div>
        {readError && <p role="alert" className="generate-error">{readError}</p>}
        {reading && <span role="status">小陈正在读这一章…</span>}
        {draftReview && (draftReview.prose === prose
          ? <ReaderCard {...draftReview} source="当前正文" revise={revise} />
          : <span>试读的正文已改动，请重新盲读。</span>)}
      </>}
      <ol className="agent-pipeline" aria-label="双视角写作进度">
        {['并行取证', '流式撰写', '规则防泄密', '盲测读者'].map((label, index) => {
          const skipped = index === 3 && skipReader && (phase < 4 || !readerState)
          const active = running && phase === index && !skipped
          const done = phase > index && !skipped && !edited.current
          return <li key={label} aria-current={active ? 'step' : undefined}
            className={done ? 'complete' : skipped ? 'skipped' : ''}>
            <b>{done ? <Check size={12} /> : skipped ? '–' : index + 1}</b>{label}
          </li>
        })}
      </ol>
      {running && !streamedProse && <div aria-hidden="true" className="skeleton" />}
      {beat && (
        <div className="sa-beat-banner">
          <Sparkles size={13} />
          <span>已载入故事线节拍：<strong>{beat.title}</strong></span>
        </div>
      )}

      {(stageMsg || running) && (
        <div className="sa-stage-bar">
          <span>{stageMsg}</span>
          {elapsedMs > 0 && <small>{(elapsedMs / 1000).toFixed(1)}s</small>}
          {running && <Button variant="ghost" onClick={activity.pause}>暂停并重新编辑</Button>}
        </div>
      )}

      {error && <p role="alert" className="generate-error">{error}</p>}

      {(streamedProse || ready || paused) && (
        <div className="sa-prose-box">
          <header>
            <strong>候选正文</strong>
            {ready && <Button variant="ghost" disabled={!canCommit} onClick={() => commit('replace')}>替换本章正文</Button>}
            {isScript && (ready || paused) && <Button variant="ghost" onClick={() => setEditScript(v => !v)}>{editScript ? scriptLabel + '预览' : '编辑' + scriptLabel}</Button>}
            {(ready || paused) && <CopyCandidate text={streamedProse} />}
            <small>{streamedProse.replace(/\s/g, '').length} 字</small>
          </header>
          {isScript && !editScript ? <ScriptPreview game={formatType === 'game_script'} text={streamedProse} />
            : ready || paused ? <Textarea aria-label="微调候选正文" rows={10} disabled={committing} value={streamedProse} onChange={event => {
              edited.current = true
              if (running) activity.pause()
              setStageMsg('')
              setStreamedProse(event.target.value)
              setReaderState(null)
              setComparison(null)
              setHarness(undefined)
              setGuardPassed(null)
              setGuardIssues([])
              if (!paused) setCommitNotice('已手动微调，原盲测结果不再适用。')
            }} /> : <pre className={formatType === 'short_drama' ? 'fountain-preview' : ''}>{streamedProse}</pre>}
          <div className="sa-commit-actions">
            <Button variant={hasNext ? 'secondary' : 'primary'} disabled={!canCommit} onClick={() => commit('append')}>
              {committing ? <Loader2 className="spin" size={14} /> : <Check size={14} />} 写入当前章
            </Button>
            {hasNext && <Button disabled={!canCommit} onClick={() => commit('append', true)}>写入本章并切到下一章 →</Button>}
            <Button variant="secondary" disabled={!canCommit} onClick={() => commit('new')}>
              {newChapter.label}
            </Button>
          </div>
          {commitNotice && <p className="adoption-notice">{commitNotice}</p>}
        </div>
      )}

      {readerState && comparison ? (
        <ReaderCard readerState={readerState} comparison={comparison} source="候选正文"
          revise={instruction => {
            if (chapter?.content.includes(streamedProse)) return revise(instruction)
            // The uncommitted candidate is not the manuscript. Target the next writer pass.
            const reference = '\n参考候选：' + streamedProse
            setGoal(goal + '\n' + instruction + (goal.includes(reference) ? '' : reference))
            goalInput.current?.focus()
          }}>{diagnostics}</ReaderCard>
      ) : (scout || streamedProse || guardIssues.length > 0) && <Diagnostics>{diagnostics}</Diagnostics>}

      <Button className="one-click" onClick={runScene} disabled={running || reading || committing || !chapter}>
        {running ? <><Loader2 className="spin" size={15} />{generatedFrom.current && streamedProse && (ready || commitNotice) ? '后台盲测中…' : '正在写作…'}</> : paused ? '重新生成' : streamedProse ? '换一版' : '一键生成本章正文'}
      </Button>
      <label className="sa-check">
        <input type="checkbox" checked={autoWrite} disabled={running || committing} onChange={e => setAutoWrite(e.target.checked)} />
        空白章生成后自动写入{hasNext ? '并切到下一章' : ''}
      </label>
        <Field label="微调本场目标（可选）">
          <Textarea
            rows={3}
            ref={goalInput} value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder={formatType === 'game_script' ? '可留空，或指定任务目标、玩家选项和状态变化' : formatType === 'screenplay' || formatType === 'short_drama'
              ? '例如：第3场 内景 档案室 夜，主角试探管理员，对白暗藏锋芒但不能点破真相'
              : '例如：林雾向管理员询问旧钟楼火灾记录，管理员神情紧张并护住口袋里的硬物'}
          />
        </Field>

      <details className="sa-settings">
        <summary>高级约束与秘密</summary>
          <div className="sa-boundaries">
            <Field label="可写线索（每行一条）">
              <Textarea rows={2} value={canWriteText} onChange={(e) => setCanWriteText(e.target.value)} placeholder="角色可观察到的动作、对话、细节" />
            </Field>
            <Field label="保密约束（盲测读者不可见）">
              <Textarea rows={2} value={secretText} onChange={(e) => setSecretText(e.target.value)} placeholder="隐藏真相，Writer 只能通过潜台词暗示，严禁直说" />
            </Field>
            <div className="sa-two-col">
              <Field label="希望读者注意到">
                <Textarea rows={2} value={shouldNoticeText} onChange={(e) => setShouldNoticeText(e.target.value)} placeholder="例如：管理员紧张、口袋硬物" />
              </Field>
              <Field label="禁止读者猜破">
                <Textarea rows={2} value={mustNotKnowText} onChange={(e) => setMustNotKnowText(e.target.value)} placeholder="例如：钥匙打开暗柜" />
              </Field>
            </div>
          </div>
      </details>
      <details className="sa-settings">
        <summary>高级选项 · 模型与盲测</summary>
        <div className="sa-toggles">
          <label className="sa-check">
            <input type="checkbox" checked={useStrongWriter} onChange={(e) => setUseStrongWriter(e.target.checked)} />
            <span>强模型主笔</span>
          </label>
          <label className="sa-check">
            <input type="checkbox" disabled={running || skipReader} checked={strictReader} onChange={e => setStrictReader(e.target.checked)} />
            <span>严格双视角门禁</span>
          </label>
          <label className="sa-check">
            <input type="checkbox" disabled={running || strictReader} checked={skipReader} onChange={(e) => setSkipReader(e.target.checked)} />
            <span>极速跳过盲测</span>
          </label>
        </div>
      </details>
    </div>
  )
}

function Diagnostics({ children }: { children: ReactNode }) {
  return <details className="sa-diagnostics">
    <summary>🔬 专业诊断</summary>
    <div>{children}</div>
  </details>
}

function ReaderCard({ readerState, comparison, source, revise, children }: ReaderReview & {
  source: string
  revise: (goal: string) => void
  children?: ReactNode
}) {
  const detail = readerState.highlightedQuotes?.[0] || readerState.rememberedClues[0] || readerState.knownFacts[0]
  const guess = readerState.suspicions[0] || readerState.openQuestions[0]
  const focus = detail ? `围绕「${detail}」，` : ''
  return <section className="sa-reader-card">
    <header>
      <div><b className="reader-avatar" aria-hidden="true">陈</b><strong>普通读者「小陈」读后感</strong></div>
      <small>{source}</small>
    </header>
    <dl>
      <dt>刚读完的感受</dt><dd>{readerState.naturalReaction || readerState.summary}</dd>
      <dt>最在意的细节</dt><dd>{detail || '还没有哪处细节让我特别留意。'}</dd>
      <dt>对后续的猜测</dt><dd>{guess || '接下来会发生什么，我还猜不准。'}</dd>
    </dl>
    <div className="reader-actions">
      <Button onClick={() => revise(focus + '把真相藏深一点。保留线索，用动作或潜台词替换说破答案的旁白。')}>把真相藏深一点</Button>
      <Button variant="secondary" onClick={() => revise(focus + '把线索挑明一点。加强一处读者能观察到的细节，保留悬念。')}>把线索挑明一点</Button>
    </div>
    <Diagnostics>
      <ArbiterVerdict comparison={comparison} />
      {children}
      <div className="sa-emotions">
        {[
          ['好奇', readerState.emotions.curiosity],
          ['紧张', readerState.emotions.tension],
          ['惊讶', readerState.emotions.surprise],
          ['困惑', readerState.emotions.confusion],
        ].map(([label, val]) => (
          <div key={String(label)} className="sa-emo-row">
            <span>{label}</span>
            <div className="sa-emo-bar"><i style={{ width: `${Math.min(100, Math.max(0, Number(val)))}%` }} /></div>
            <small>{val}</small>
          </div>
        ))}
      </div>
      <div className="sa-reader-lists">
        {readerState.rememberedClues.length > 0 && <p><strong>记住线索：</strong>{readerState.rememberedClues.join('；')}</p>}
        {readerState.suspicions.length > 0 && <p><strong>产生怀疑：</strong>{readerState.suspicions.join('；')}</p>}
        {readerState.openQuestions.length > 0 && <p><strong>想追问：</strong>{readerState.openQuestions.join('；')}</p>}
      </div>
      {comparison.exitLevel === 'exit_2_replan' && (
        <p className="sa-exit2-warn"><Eye size={13} /> 建议回到「大纲与故事线」调整信息揭示顺序。</p>
      )}
    </Diagnostics>
  </section>
}

const branchLabels: Record<ArbiterClass, string> = {
  character_lie_overturned: '推翻角色谎言',
  legitimate_reveal: '合法揭示',
  compatible_addition: '兼容增补',
  true_violation: '需定向修补',
}

function ArbiterVerdict({ comparison }: { comparison: Comparison }) {
  const label = VERDICT_LABEL[comparison.verdict] || comparison.verdict
  return <div className="sa-verdict">
    <Badge tone={comparison.passed ? 'teal' : 'red'}>
      {comparison.arbiterClass ? branchLabels[comparison.arbiterClass] : label}
    </Badge> {comparison.arbiterClass ? label : '预期与实际反应'}
    <p className="sa-reader-summary">{comparison.summary}</p>
    {comparison.rationale && comparison.rationale !== comparison.summary && <p>{comparison.rationale}</p>}
    {comparison.rewriteGuidance && <p>{comparison.rewriteGuidance}</p>}
  </div>
}

function HarnessDetails({ data }: { data: HarnessDiagnostics }) {
  const { projection, readerMemory, patches, lockedClues, revisionCap } = data
  return <div className="sa-harness-details">
    <div>
      <strong>行为投影 · {projection.count} 条</strong>
      {projection.count > 0 && <p>以可见动作传达潜台词。{[...new Set(projection.cues)].join(' ')}</p>}
    </div>
    <div>
      <strong>ConWriter 锁定线索词</strong>
      <p>{lockedClues.length ? lockedClues.join('、') : '暂无锁定短语'}</p>
      <p>逐句修补 ≤ {revisionCap} 轮 · 已用 {patches.length} 轮</p>
      {patches.map(patch => <p key={patch.round}>第 {patch.round} 轮 · 定位第 {patch.targets.join('、')} 句
        {patch.changed.length ? '，已修补第 ' + patch.changed.join('、') + ' 句' : '，保留原句'}</p>)}
    </div>
    <div>
      <strong>读者记忆</strong>
      <p>{readerMemory
        ? '近文 ' + readerMemory.recentScenes + ' 章 · ' + (readerMemory.hasSnapshot ? '已载入快照' : '暂无快照') + ' · FTS 召回 ' + readerMemory.recallHits + ' 处'
        : '本次未盲读'}</p>
    </div>
  </div>
}
