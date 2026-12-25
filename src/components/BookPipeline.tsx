import { useEffect, useState } from 'react'
import { AlertTriangle, Check, ChevronRight, Pause } from 'lucide-react'
import { useActivity } from '../activity-context'
import { api, reportError, userMessage } from '../api'
import { proseQueue, writeBook } from '../full-book'
import { useProject } from '../project-context'
import type { StoryBeat, StoryOutline, Volume } from '../types'
import type { OutlineChapter } from './OutlineTree'
import { Button, LoadingState, Modal } from './ui'

export function BookPipeline({ outlines, volumes, chapters, disabled, setRunning, onSaved, refresh }: {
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
    setSnapshot(undefined)
    setError('')
    try { setSnapshot(await api<OutlineChapter[]>(`/api/projects/${projectId}/chapters?view=outline`)) }
    catch (caught) { setError(userMessage(caught)) }
  }
  const start = () => activity.run(async ({ signal }) => {
    if (!queue.length) return
    setOpen(false)
    setRunning(true)
    setNotice('')
    setError('')
    setProgress('正在读取章节与节拍…')
    let saved = 0
    let title = ''
    try {
      const { beats } = await api<{ beats: StoryBeat[] }>(`/api/projects/${projectId}/beats`, { signal })
      await writeBook({ projectId, formatType: project?.format_type, queue, beats, skipReader: fast, signal,
        onStart(chapter, index) {
          title = chapter.title
          setProgress(`正在生成第 ${index + 1} / ${queue.length} 章 · 《${title}》`)
        },
        onSaved(chapter, words) { saved++; onSaved(chapter, words) },
      })
      setNotice(`本次已生成并保存 ${saved} 章正文，可前往写作台审阅。`)
    } catch (caught) {
      if (signal.aborted) setNotice(`已暂停，已保存 ${saved} 章。${scope === 'empty' ? '选择「仅生成空白章节」可继续。' : '未完成的章节保留原稿。'}`)
      else setError(`${title ? '《' + title + '》' : ''}生成中止，已保存 ${saved} 章。${userMessage(caught)}`)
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
        : <Button onClick={confirm} disabled={disabled}>一键生成全书正文</Button>}
    </div>
    {progress && <LoadingState label={progress} />}
    {!open && (notice || error) && <div className={error ? 'form-error' : 'creation-notice'} role={error ? 'alert' : 'status'}>
      {error || notice}<Button variant="ghost" onClick={() => { setNotice(''); setError('') }}>关闭</Button></div>}
    {open && <Modal title="一键生成全书正文" onClose={() => setOpen(false)} footer={<>
      <Button variant="ghost" onClick={() => setOpen(false)}>取消</Button>
      {error ? <Button onClick={confirm}>重新读取</Button> :
        <Button disabled={!queue.length} onClick={start}>确认生成 {queue.length} 章</Button>}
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
          <p role="status"><strong>本次生成 {queue.length} 章</strong>　全书共 {snapshot.length} 章<br />
            {!snapshot.length ? '请先创建章节或拆分逐章细纲。' : !queue.length ? '所有章节均已有正文。' :
              scope === 'all' ? '将逐章替换已有正文，原稿可从历史版本恢复。' : '逐章保存。切换页面不影响生成，刷新会停止后续章节。'}</p>
        </>}
      </div>
    </Modal>}
  </section>
}
