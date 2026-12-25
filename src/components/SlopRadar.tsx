import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { scanSlop, sentenceRange } from '../lib/slop-radar'
import { Button, IconButton } from './ui'

export type RevisionTarget = (goal: string, range?: ReturnType<typeof sentenceRange>) => void

export function SlopRadar({ content, revise }: { content: string; revise: RevisionTarget }) {
  const [source, setSource] = useState(content)
  const [open, setOpen] = useState(false)
  const report = useMemo(() => scanSlop(source), [source])
  const drawer = useRef<HTMLDivElement>(null)
  const id = useId()
  useEffect(() => {
    if (source === content) return
    const timer = setTimeout(() => setSource(content), 240)
    return () => clearTimeout(timer)
  }, [content, source])
  const { findings, level, score, sentenceLengthVariance, dialogueRatio } = report
  return <>
    <button className="radar-pill" data-level={level} popoverTarget={id}
      aria-label={`AI 味体检 · ${findings.length} 处提示`}>
      <i />AI 味 · {findings.length}
    </button>
    <div ref={drawer} id={id} popover="auto" role="dialog" aria-label="AI 味体检" className="radar-drawer"
      onBeforeToggle={event => {
        setOpen(event.newState === 'open')
        if (event.newState === 'open') setSource(content)
      }}>
      <header><strong>AI 味体检 · {score} 分</strong><IconButton label="关闭体检" onClick={() => drawer.current?.hidePopover()}><X size={16} /></IconButton></header>
      <p>本地规则 · 零 Token　句长方差 {sentenceLengthVariance.toFixed(1)}　对白占比 {Math.round(dialogueRatio * 100)}%</p>
      {!findings.length && <p>暂未发现常见套话。</p>}
      {open && findings.map(({ start, end, snippet, label, suggestion }) => <article key={start + label}>
        <strong>{label}</strong>
        <blockquote>{snippet}</blockquote>
        <p>{suggestion}</p>
        <Button variant="secondary" onClick={() => {
          drawer.current?.hidePopover()
          revise(`去 AI 味定向润色，调整「${snippet}」。${suggestion}保留事实、视角和线索。`, sentenceRange(source, start, end))
        }}>去 AI 味定向润色</Button>
      </article>)}
    </div>
  </>
}
