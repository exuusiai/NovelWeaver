import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Check, ChevronRight, Compass, Sparkles } from 'lucide-react'
import { useActivity } from '../activity-context'
import { patch, post, userMessage } from '../api'
import { streamDraft, type Direction } from '../plot-drafts'
import { useProject } from '../project-context'
import type { Chapter, StoryBeat } from '../types'
import type { OutlineChapter } from './OutlineTree'
import { CopyCandidate } from './WriteCandidate'
import { Button, Field, LoadingState, Modal, Textarea } from './ui'

export function PlotWorkshop({ chapters, close, saved }: {
  chapters: OutlineChapter[]
  close: () => void
  saved: (notice: string) => void
}) {
  const { projectId } = useProject()
  const navigate = useNavigate()
  const activity = useActivity()
  const [step, setStep] = useState(0)
  const [instruction, setInstruction] = useState('')
  const [directions, setDirections] = useState<Direction[]>([])
  const [chosen, setChosen] = useState(-1)
  const [scene, setScene] = useState('')
  const [pending, setPending] = useState<'directions' | 'scene' | 'save' | null>(null)
  const [error, setError] = useState('')
  const [targetId, setTargetId] = useState(() =>
    chapters.find(c => c.id === sessionStorage.getItem('novelweaver.chapter'))?.id || chapters[0]?.id || '')
  const target = chapters.find(c => c.id === targetId)
  const direction = directions[chosen]
  const dismiss = () => {
    if (pending === 'save') return
    activity.pause()
    close()
  }
  const propose = () => activity.run(async ({ signal }) => {
    setPending('directions')
    setError('')
    try {
      const result = await post<{ directions: Direction[] }>(`/api/v2/projects/${projectId}/plot-directions`, { instruction }, signal)
      setDirections(result.directions)
      setChosen(-1)
      setScene('')
    } catch (caught) {
      if (!signal.aborted) setError(userMessage(caught))
    } finally { setPending(null) }
  })
  const expand = () => activity.run(async ({ signal }) => {
    setPending('scene')
    setScene('')
    setError('')
    const prompt = `把选定方向展开为具体场景提纲，写出目标、出场人物、关键动作、结尾钩子。新提议单独列出，等待作者确认。\n${JSON.stringify(direction)}\n作者偏好：${instruction}`
    try {
      await streamDraft(projectId, prompt, signal, setScene)
      setStep(1)
    } catch (caught) {
      setScene('')
      if (!signal.aborted) setError(userMessage(caught))
    } finally { setPending(null) }
  })
  const save = async (destination: 'outline' | 'beat' | 'write') => {
    setPending('save')
    setError('')
    try {
      if (destination === 'outline') {
        const chapter = target
          ? await patch<Chapter>(`/api/chapters/${target.id}`, {
            detailedOutline: [target.detailed_outline, scene.trim()].filter(Boolean).join('\n\n'),
            baseRevision: target.revision, expectedUpdatedAt: target.updated_at,
          })
          : await post<Chapter>(`/api/projects/${projectId}/chapters`, { title: direction.title, detailedOutline: scene.trim() })
        sessionStorage.setItem('novelweaver.chapter', chapter.id)
        saved(`已写入《${chapter.title}》细纲。${target ? '可在写作台历史版本中恢复。' : ''}`)
      } else {
        const beat = await post<StoryBeat>(`/api/projects/${projectId}/beats`, {
          title: direction.title, chapterId: targetId || null, goal: scene.trim(),
        })
        saved(`已保存节拍《${beat.title}》。`)
        if (destination === 'write') navigate(`/write?beatId=${beat.id}${targetId ? '&chapterId=' + targetId : ''}`)
      }
    } catch (caught) { setError(userMessage(caught)) }
    finally { setPending(null) }
  }
  return <Modal title="分步剧情工坊" onClose={dismiss} footer={<>
    {pending && pending !== 'save' && <Button variant="secondary" onClick={activity.pause}>暂停并重新编辑</Button>}
    {step === 0 ? <>
      <Button variant="secondary" disabled={!!pending} onClick={propose}><Compass size={16} />{directions.length ? '重新提方向' : '提出 3 个方向'}</Button>
      <Button disabled={!!pending || !direction} onClick={expand}><Sparkles size={15} />生成场景提纲</Button>
    </> : <>
      <Button variant="ghost" disabled={!!pending} onClick={() => { setError(''); setStep(step - 1) }}>上一步</Button>
      <CopyCandidate text={scene} />
      {step === 1 ? <Button disabled={!scene.trim()} onClick={() => setStep(2)}>确认场景提纲 <ChevronRight size={15} /></Button> : <>
        <Button variant="secondary" disabled={!!pending} onClick={() => save('outline')}>一键写入细纲</Button>
        <Button variant="secondary" disabled={!!pending} onClick={() => save('beat')}>保存为节拍</Button>
        <Button disabled={!!pending} onClick={() => save('write')}>保存节拍并去写正文</Button>
      </>}
    </>}
  </>}>
    <div className="plot-workshop">
      <ol className="workshop-steps">{['选择剧情方向', '确认场景提纲', '写入正文/节拍'].map((label, index) =>
        <li key={label} aria-current={step === index ? 'step' : undefined} className={index < step ? 'done' : ''}>
          <b>{index < step ? <Check size={16} /> : index + 1}</b>{label}{index < 2 && <ChevronRight size={15} />}</li>)}</ol>
      {error && <p role="alert" className="form-error">{error}</p>}
      {step === 0 && <>
        <Field label="下一场想往哪里走？（可选）">
          <Textarea rows={2} maxLength={1000} disabled={!!pending} placeholder="例如，让两位盟友因一个小误会站到对立面，暂时保留真相。"
            value={instruction} onChange={e => setInstruction(e.target.value)} />
        </Field>
        {pending === 'scene' ? <><LoadingState label="正在展开场景提纲" />{scene && <pre>{scene}</pre>}</>
          : pending === 'directions' ? <><LoadingState label="正在构思三个不同方向" />
            <div className="direction-list" aria-hidden="true">{[1,2,3].map(i => <div key={i} className="skeleton" />)}</div></>
          : directions.length ? <div className="direction-list">{directions.map((dir, i) =>
            <button key={dir.title} aria-pressed={chosen === i} className={`direction-card ${chosen === i ? 'chosen' : ''}`}
              onClick={() => { setChosen(i); setError('') }}>
              <span className="direction-index">方向 0{i + 1}{chosen === i && <Check size={16} />}</span>
              <strong>{dir.title}</strong>
              <span><b>推进</b>{dir.advances}</span><span><b>代价</b>{dir.cost}</span><span><b>关系</b>{dir.relation}</span>
              {!!dir.novel.length && <small>新提议 · {dir.novel.join('、')}</small>}
            </button>)}</div>
          : <div className="workshop-intro"><Compass size={30} /><div><strong>先比较三个走向，再决定下一场戏</strong>
            <p>结合全书大纲和最近事件，分别看清剧情推进、人物代价与关系变化。选中后可修改提纲。</p></div></div>}
      </>}
      {step === 1 && <Field label={`${direction.title} · 场景提纲`} hint="可直接修改，删去不打算采用的新设定。">
        <Textarea aria-label="微调场景提纲" rows={10} value={scene} onChange={e => setScene(e.target.value)} /></Field>}
      {step === 2 && <>
        <Field label="目标章节"><select className="input" disabled={!!pending} value={targetId} onChange={e => setTargetId(e.target.value)}>
          {chapters.map(c => <option key={c.id} value={c.id}>{c.title}</option>)}
          <option value="">暂不绑定章节（写入细纲时新建章节）</option>
        </select></Field>
        <pre>{scene}</pre>
        <p>写入细纲会追加提纲。选择去写正文，会将节拍带到写作台，由你生成并审阅正文。</p>
      </>}
    </div>
  </Modal>
}
