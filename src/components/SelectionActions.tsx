import { useEffect, useRef, useState, type RefObject } from 'react'
import { Expand, Scissors, BookCheck, WandSparkles } from 'lucide-react'
import { generateCandidate } from '../api'
import type { Chapter, GenerationResult } from '../types'
import { Button, LoadingState, MarkdownLike, Modal } from './ui'

type Passage = NonNullable<GenerationResult['selectionSnapshot']>
const actions = [
  { label: '扩写', icon: Expand, goal: '只扩写本次源稿，增加具体的感官、环境和动作细节。' },
  { label: '精简', icon: Scissors, goal: '只精简本次源稿，删去重复解释，收紧节奏，强化对白张力。' },
  { label: '核对设定', icon: BookCheck, goal: '只审查本次源稿与项目记忆、世界规则、已确认事实及人物知情范围的一致性。列出冲突与依据，区分证据不足的情况。' },
  { label: '局部改稿', icon: WandSparkles, goal: '' },
] as const
type Action = typeof actions[number]
type Props = {
  projectId: string
  editor: RefObject<HTMLTextAreaElement | null>
  passage: Passage | null
  hide: () => void
  prepare: () => Promise<Chapter | null>
  revise: () => void
  replace: (passage: Passage, text: string) => void
}

export function SelectionActions({ projectId, editor, passage, hide, prepare, revise, replace }: Props) {
  const [index, setIndex] = useState(0)
  const [preview, setPreview] = useState<{ action: Action; source: Passage; result?: GenerationResult; error?: string }>()
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])
  const close = () => {
    active.current?.abort()
    setPreview(undefined)
  }
  const run = async (action: Action) => {
    if (!passage) return
    hide()
    if (!action.goal) return revise()
    const controller = new AbortController()
    active.current = controller
    const review = action.label === '核对设定'
    const request = { action, source: passage }
    setPreview(request)
    try {
      const chapter = await prepare()
      const { chapterId, start, end, text } = passage
      if (!chapter || chapter.id !== chapterId || chapter.content.slice(start, end) !== text)
        throw new Error('选区已变化，请重新选择正文。')
      if (controller.signal.aborted) return
      const result = await generateCandidate({
        projectId, chapterId, baseRevision: chapter.revision, range: { start, end }, chapterContent: text,
        operation: review ? 'review' : 'draft',
        goal: action.goal + (review ? '' : '保留事实与视角、体裁和格式。只返回替换选区的正文，不续写后文，不附解释。'),
      }, controller.signal)
      if (!controller.signal.aborted) setPreview({ ...request, result })
    } catch (error) {
      if (!controller.signal.aborted) setPreview({ ...request, error: (error as Error).message })
    }
  }
  if (preview) {
    const { result, error, action, source } = preview
    const review = action.label === '核对设定'
    return <Modal title={action.label + ' · 选中段落'} onClose={close} footer={<>
      <Button variant="ghost" onClick={close}>{result || error ? '关闭' : '取消'}</Button>
      {!review && result && <Button onClick={() => { replace(source, result.output); close() }}>替换选中段落</Button>}
    </>}>
      <blockquote className="selection-source">{source.text}</blockquote>
      {result?.verification?.hints?.map((hint, i) => <p className="correction-note" key={i}>{hint}</p>)}
      {error ? <p role="alert" className="form-error">{error}</p> : result
        ? <MarkdownLike text={result.output} citations={result.citations} />
        : <LoadingState label={review ? '正在核对项目记忆与世界设定…' : '正在生成候选…'} />}
    </Modal>
  }
  if (!passage) return null
  return <div className="selection-anchor">
    <div className="selection-bar" role="toolbar" aria-label="选区 AI 工具"
      onMouseDown={e => e.preventDefault()}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) hide() }}
      onKeyDown={e => {
        if (e.key === 'Escape') { e.stopPropagation(); hide(); editor.current?.focus(); return }
        const next = ({ ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: actions.length - 1 } as Record<string, number>)[e.key]
        if (next === undefined) return
        e.preventDefault()
        e.currentTarget.querySelectorAll('button')[(next + actions.length) % actions.length].focus()
      }}>
      {actions.map(({ label, icon: Icon }, i) => <button type="button" key={label} tabIndex={i === index ? 0 : -1}
        onFocus={() => setIndex(i)} onClick={() => void run(actions[i])}><Icon size={14} />{label}</button>)}
    </div>
  </div>
}
