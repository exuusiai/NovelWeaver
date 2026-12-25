import { createContext, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowRight, Compass, PenLine } from 'lucide-react'
import { post, reportError, userMessage } from '../api'
import { useDensity } from '../density-context'
import { samples } from '../lib/tour-samples'
import { useProject } from '../project-context'
import type { Chapter, Project } from '../types'
import { Button, Textarea, tooltip } from './ui'

// Keep the original flag so returning authors don't get a second first run.
const storageKey = 'novelweaver.tour.v1'
export type Guide = { chapterId: string; secret?: string; dismiss: () => void }
export const GuideContext = createContext<Guide | null>(null)

export function GuideRibbon({ step, dismiss }: { step: number; dismiss: () => void }) {
  return <div className="guide-ribbon" aria-live="polite">
    <ol aria-label="首次上手">
      {['让 AI 当一次读者', '试试局部改稿或去 AI 味', '采纳修改或切到工作台'].map((label, index) =>
        <li key={label} aria-current={step === index + 1 ? 'step' : undefined}>
          <b>{index < step - 1 ? '✓' : index + 1}</b>{label}
        </li>)}
    </ol>
    <button onClick={dismiss}>我已熟悉，收起</button>
  </div>
}

export function OnboardingTour({ onStart }: { onStart: (guide: Guide | null) => void }) {
  const navigate = useNavigate()
  const { loading, addProject, reloadProjects } = useProject()
  const { setDensity } = useDensity()
  const dialog = useRef<HTMLDialogElement>(null)
  const [index, setIndex] = useState(0)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pendingProject = useRef<Project | null>(null)
  const sample = samples[index]
  const content = sample ? sample.paragraphs.join('\n\n') : draft

  useEffect(() => {
    if (!loading && !localStorage.getItem(storageKey)) dialog.current?.showModal()
  }, [loading])
  const close = () => {
    localStorage.setItem(storageKey, '1')
    dialog.current?.close()
    onStart(null)
  }
  const select = (choice: number) => {
    if (choice !== index) pendingProject.current = null
    setIndex(choice)
    setError('')
  }
  const start = async () => {
    if (busy || !content.trim()) return
    setBusy(true)
    setError('')
    const name = sample?.title ?? '我的第一篇草稿'
    try {
      // If chapter creation fails, retry in the project we just created.
      const project = pendingProject.current ?? await post<Project>('/api/projects', { name, genre: sample?.genre })
      pendingProject.current = project
      const chapter = await post<Chapter>(`/api/projects/${project.id}/chapters`, { title: name, content })
      pendingProject.current = null
      close()
      setDraft('')
      addProject(project)
      onStart({ chapterId: chapter.id, secret: sample?.secret, dismiss: () => onStart(null) })
      setDensity('lite')
      navigate('/write?chapterId=' + encodeURIComponent(chapter.id))
      void reloadProjects().catch(reportError)
    } catch (cause) {
      setError(userMessage(cause))
    } finally { setBusy(false) }
  }

  return <>
    <button className="tour-open" {...tooltip('新手引导')} onClick={() => dialog.current?.showModal()}>
      <Compass size={16} /><span>新手引导</span>
    </button>
    <dialog ref={dialog} className="tour" aria-labelledby="tour-title" onCancel={e => { e.preventDefault(); if (!busy) close() }}>
      <header><strong>新手引导 · 30 秒上手</strong><Button variant="ghost" disabled={busy} onClick={close}>跳过</Button></header>
      <h2 id="tour-title">先让一位读者看看你的故事</h2>
      <p>挑一篇样稿，或贴入自己的草稿。试试看，读者能猜到你藏的秘密吗？</p>
      <div className="tour-choices" role="group" aria-label="选择试读稿">
        {samples.map((item, i) => <button key={item.title} disabled={busy} aria-pressed={index === i}
          onClick={() => select(i)}>
          <small>{item.tag}</small><strong>{item.title}</strong>
        </button>)}
        <button aria-pressed={!sample} disabled={busy} onClick={() => select(-1)}>
          <PenLine size={16} />粘贴我的草稿
        </button>
      </div>
      {sample ? <section className="tour-preview" key={index} tabIndex={0} aria-label="样稿预览">{content}</section>
        : <Textarea className="tour-preview" aria-label="我的草稿" disabled={busy} value={draft}
            onChange={e => setDraft(e.target.value)} placeholder="把想试读的一段正文粘贴到这里……" />}
      {error && <p role="alert">{error}</p>}
      <footer>
        <button className="tour-jump" disabled={busy} onClick={() => { close(); navigate('/') }}>去首页试试</button>
        <Button disabled={busy || !content.trim()} onClick={start}>{busy ? '正在创建…' : '创建项目，开始试读'}<ArrowRight size={15} /></Button>
      </footer>
    </dialog>
  </>
}
