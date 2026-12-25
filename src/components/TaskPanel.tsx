import { chapterGoal } from '../../shared/prose'
import { useJobActivity } from '../activity-context'
import { ScriptPreview } from './Screenplay'
import { useProject } from '../project-context'
import { WriteCandidate, type NewChapterTarget } from './WriteCandidate'
import type { Artifact } from '../../server/tasks/contracts'
import { useRunPolling } from './useRunPolling'
import { useEffect, useState } from 'react'
import { api, post, userMessage } from '../api'
import { Button, Field, Input, Textarea } from './ui'
import type { Chapter, StoryBeat } from '../types'
import type { Run } from '../../server/harness/protocol'
import type { TaskResolution, Operation } from '../../server/tasks/contracts'

const choices: Array<[Operation, string]> = [
  ['draft', '独立故事 / 场景'],
  ['continue', '章节续写'],
  ['outline', '全书大纲'],
  ['chapter_outline', '本章细纲'],
  ['plot', '剧情候选'],
  ['revise', '局部改稿'],
  ['review', '一致性审查'],
  ['extract', '结构提取'],
  ['qa', '项目问答'],
]
const missingLabels: Record<string, string> = {
  operation: '操作目的',
  goal: '任务要求',
  chapterId: '当前章节',
  sourceText: '待分析正文',
  holderId: '视角人物身份',
}
interface TaskPanelProps {
  projectId: string
  chapter: Chapter | null
  beat?: StoryBeat
  newChapter: NewChapterTarget
  prepare: () => Promise<Chapter | null>
  onSaved: () => Promise<void>
  onRevise: () => void
}

export function TaskPanel({ projectId, chapter, beat, onRevise, prepare, onSaved, newChapter }: TaskPanelProps) {
  const { project } = useProject()
  const [operation, setOperation] = useState<Operation>('draft')
  const [customGoal, setGoal] = useState<string>()
  const goal = customGoal ?? (operation === 'continue' && chapter ? chapterGoal(chapter, beat) : '写一个围绕选择与代价的独立场景。')
  const [holder, setHolder] = useState('')
  const [identities, setIdentities] = useState<Array<{ id: string; name: string; summary: string }>>([])
  useEffect(() => {
    let alive = true
    setHolder('')
    void api<Array<{ id: string; name: string; summary: string }>>(
      `/api/projects/${projectId}/entities?type=character`,
    )
      .then((rows) => {
        if (!alive) return
        setIdentities(rows)
        const matching = rows.filter((row) => row.name === chapter?.pov)
        if (matching.length === 1) setHolder(matching[0].id)
      })
      .catch((error) => {
        if (alive) setError(error.message)
      })
    return () => {
      alive = false
    }
  }, [projectId, chapter?.id, chapter?.pov])
  const [storyScale, setScale] = useState('unspecified'),
    [structure, setStructure] = useState('unspecified'),
    [target, setTarget] = useState('')
  const [plan, setPlan] = useState<TaskResolution | null>(null),
    [run, setRun] = useState<Run | null>(null)
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [edited, setEdited] = useState(false)
  useEffect(() => {
    setPlan(null)
    setRun(null)
    setError('')
  }, [projectId, chapter?.id])
  useEffect(() => {
    setPlan(null)
    setEdited(true)
  }, [operation, goal, storyScale, structure, target, holder, chapter?.content, chapter?.detailed_outline, chapter?.revision])
  const running = run?.status === 'running' || run?.stopReason === 'created'
  useJobActivity(busy || running)
  useRunPolling('tasks', run, setRun, setError)
  const pause = async () => {
    if (!run || !running) return
    setRun(await post<Run>('/api/tasks/runs/' + run.id + '/cancel', {}))
  }
  const request = (chapter: Chapter | null) => ({
    projectId,
    operation,
    goal: goal.trim() || (chapter && operation === 'continue' ? chapterGoal(chapter, beat) : ''),
    storyScale,
    narrativeStructure: structure,
    ...(['continue', 'chapter_outline', 'review', 'extract', 'qa', 'revise'].includes(operation) && chapter
      ? {
          chapterId: chapter.id,
          chapterContent: chapter.content,
          chapterOutline: chapter.detailed_outline,
          baseRevision: chapter.revision,
          pov: chapter.pov,
          holderId: holder || undefined,
          storyTick: chapter.story_tick ?? undefined,
        }
      : {}),
    targetLength: target ? { value: Number(target), unit: 'characters' } : undefined,
  })
  const act = async (start: boolean) => {
    if (start && operation === 'revise') {
      onRevise()
      return
    }
    setBusy(true)
    setError('')
    try {
      const source = operation === 'continue' ? await prepare() : chapter
      if (operation === 'continue' && (!source || source.id !== chapter?.id)) throw new Error('请先选择当前章节。')
      const body = request(source)
      const resolved = await post<TaskResolution>('/api/tasks/resolve', body)
      setPlan(resolved)
      if (start && resolved.routeDecision.status === 'ready') {
        setRun(await post<Run>('/api/tasks/runs', body))
        setEdited(false)
      }
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const artifact = (run?.state.artifact as { artifact?: Artifact } | undefined)?.artifact
  // The controls may have changed since this run completed. Route by the artifact itself.
  const destination = artifact?.kind === 'draft' ? '正文' : artifact?.kind === 'outline' ? '全书大纲'
    : ['setting', 'answer', 'analysis'].includes(artifact?.kind ?? '') ? null : '细纲'
  const output = artifact?.text?.trim() || (artifact?.kind === 'structure' ? artifact.outline.join('\n')
    : artifact?.kind === 'findings' ? artifact.findings.map(f => f.title + '：' + f.detail).join('\n') : '')
  const verification = run?.state.artifactVerification as { status: string; hints?: string[] } | undefined
  return (
    <details className="task-panel" open>
      <summary>
        <strong>选择创作任务</strong>
      </summary>
      <div className="task-options">
        <Field label="这次要做什么">
          <select value={operation} onChange={(e) => setOperation(e.target.value as Operation)}>
            {choices.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="叙事形态">
          <select value={structure} onChange={(e) => setStructure(e.target.value)}>
            <option value="unspecified">未指定</option>
            <option value="single">单中心</option>
            <option value="ensemble">群像</option>
            <option value="episodic">单元式</option>
            <option value="relay">接力</option>
            <option value="open">开放探索</option>
          </select>
        </Field>
      </div>
      <Field label="要求">
        <Textarea value={goal} onChange={(e) => setGoal(e.target.value)} rows={3} />
      </Field>
      {chapter && ['continue', 'qa'].includes(operation) && (
        <Field label="视角人物（同名时请选择）">
          <select value={holder} onChange={(event) => setHolder(event.target.value)}>
            <option value="">按当前章节视角匹配</option>
            {identities.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name} · {person.summary}
              </option>
            ))}
          </select>
        </Field>
      )}
      <div className="task-options">
        <Field label="作品规模">
          <select value={storyScale} onChange={(e) => setScale(e.target.value)}>
            <option value="unspecified">未指定</option>
            <option value="short">短篇</option>
            <option value="medium">中篇</option>
            <option value="long">长篇</option>
          </select>
        </Field>
        <Field label="目标字数，可留空">
          <Input type="number" min="1" value={target} onChange={(e) => setTarget(e.target.value)} />
        </Field>
      </div>
      <div className="task-options">
        <Button variant="ghost" onClick={() => void act(false)} disabled={busy}>
          查看任务计划
        </Button>
        <Button onClick={() => act(true)} disabled={busy || (operation !== 'revise' && (run?.stopReason === 'created' || run?.status === 'running' || (!goal.trim() && !(operation === 'continue' && chapter))))}>
          {operation === 'revise' ? '打开局部改稿' : '执行任务'}
        </Button>
      </div>
      {running && <Button variant="secondary" onClick={pause}>暂停并重新编辑</Button>}
      {error && <p role="alert">{userMessage(error)}</p>}
      {run && (
        <div className="task-plan">
          <p>
            {edited ? '要求已变化，下面保留上一次任务结果。' : ''}任务状态：
            {run.stopReason === 'artifact_ready'
              ? '候选已完成'
              : run.stopReason === 'needs_check'
                ? '等待语义能力、证据或作者检查'
                : run.stopReason === 'created' || run.status === 'running'
                  ? '执行中'
                  : '已停止'}
          </p>
          {run.steps.at(-1)?.observation.error && <p role="alert">{userMessage(run.steps.at(-1)?.observation.error?.message)}</p>}
          {artifact && (
            <>
              <p>
                检查：
                {verification?.status === 'pass'
                  ? '通过'
                  : verification?.status === 'fail'
                    ? '未通过'
                    : '待核验'}
              </p>
              {verification?.hints?.map((hint, i) => <p key={i} className="correction-note">{hint}</p>)}
              {(project?.format_type === 'screenplay' || project?.format_type === 'game_script') && artifact.kind === 'draft'
                ? <ScriptPreview game={project.format_type === 'game_script'} text={output} />
                : <pre className="task-output">{output || JSON.stringify(artifact, null, 2)}</pre>}
              {destination && <WriteCandidate newChapter={newChapter} key={run.id} projectId={projectId} chapter={chapter} destination={destination}
                text={output} prepare={prepare} onSaved={onSaved}
                disabled={verification?.status !== 'pass' || run.stopReason !== 'artifact_ready'} />}
            </>
          )}
          <details>
            <summary>查看执行记录</summary>
            <pre>
              {JSON.stringify(
                {
                  adaptation: run.adaptation,
                  steps: run.steps,
                  verification,
                  costs: run.costs,
                },
                (key, value) => {
                  if (key === 'error' && value?.message) return userMessage(value.message)
                  if (key === 'name' && value === 'evidence_format_and_version') return '资料范围与版本'
                  return value
                },
                2,
              )}
            </pre>
          </details>
        </div>
      )}
      {plan && (
        <div className="task-plan">
          <strong>{plan.plan.label}</strong>
          <p>
            范围：
            {plan.taskSpec.targetScope === 'project'
              ? '当前项目'
              : plan.taskSpec.targetScope === 'selection'
                ? '选中段落'
                : '当前章节'}{' '}
            · 产物：
            {choices.find(([v]) => v === plan.taskSpec.operation)?.[1] ?? plan.taskSpec.artifactType}
          </p>
          {plan.routeDecision.missing.length > 0 && (
            <p>
              需要补充：
              {plan.routeDecision.missing.map((name) => missingLabels[name] ?? '任务参数').join('、')}
            </p>
          )}
          {plan.taskSpec.requiredCapabilities.some((role) => !plan.capabilitySnapshot[role]) && (
            <p>生成或检查能力尚未配置，可以先查看任务计划。</p>
          )}
          <details>
            <summary>流程与证据范围</summary>
            <pre>{JSON.stringify(plan, null, 2)}</pre>
          </details>
        </div>
      )}
    </details>
  )
}
