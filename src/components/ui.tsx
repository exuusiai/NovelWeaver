import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { reportError } from '../api'
import { Loader2, X } from 'lucide-react'
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, ComponentPropsWithRef } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

// React ignores returned promises. Keep repeat clicks out while a mutation
// is pending, and surface failures even for small modal and icon actions.
function ActionButton({ onClick, disabled, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  const [busy, setBusy] = useState(false)
  return <button {...props} title={'data-tooltip' in props ? undefined : props.title} disabled={disabled || busy} aria-busy={busy || undefined} onClick={async event => {
    try {
      const result: unknown = onClick?.(event)
      if (result instanceof Promise) {
        setBusy(true)
        await result
      }
    } catch (error) { reportError(error) }
    finally { setBusy(false) }
  }} />
}

export function Button({ className = '', variant = 'primary', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger' }) {
  return <ActionButton className={`button button-${variant} ${className}`} {...props} />
}

export const tooltip = (label: string) => ({ 'aria-label': label, 'data-tooltip': label })

// Leave title-only controls (including third-party controls) to the browser.
export function ControlTooltip() {
  useEffect(() => {
    const tip = document.createElement('div')
    tip.className = 'control-tooltip'
    tip.setAttribute('role', 'tooltip')
    tip.hidden = true
    document.body.append(tip)
    let current: HTMLElement | null = null
    const hide = () => { tip.hidden = true; current = null }
    const show = (event: Event) => {
      const target = event.target
      if (!(target instanceof Element)) return
      const el = target.closest<HTMLElement>('[data-tooltip]')
      const text = el?.dataset.tooltip
      if (!el || !text || (event.type === 'focusin' && !el.matches(':focus-visible'))) return
      if (el === current) return
      current = el
      tip.textContent = text
      tip.hidden = false
      const rect = el.getBoundingClientRect()
      const side = el.closest('.sidebar') && rect.right + tip.offsetWidth + 16 < innerWidth
      const x = side ? rect.right + 8 : rect.left + (rect.width - tip.offsetWidth) / 2
      const y = side ? rect.top + (rect.height - tip.offsetHeight) / 2
        : rect.bottom + tip.offsetHeight + 16 <= innerHeight ? rect.bottom + 8 : rect.top - tip.offsetHeight - 8
      tip.style.left = Math.max(8, Math.min(x, innerWidth - tip.offsetWidth - 8)) + 'px'
      tip.style.top = Math.max(8, Math.min(y, innerHeight - tip.offsetHeight - 8)) + 'px'
    }
    const leave = (event: MouseEvent | FocusEvent) => {
      if (!(event.relatedTarget instanceof Node && current?.contains(event.relatedTarget))) hide()
    }
    const controller = new AbortController()
    const options = { signal: controller.signal, capture: true }
    document.addEventListener('pointerover', show, options)
    document.addEventListener('focusin', show, options)
    document.addEventListener('pointerout', leave, options)
    document.addEventListener('focusout', leave, options)
    document.addEventListener('pointerdown', hide, options)
    document.addEventListener('keydown', e => { if (e.key === 'Escape') hide() }, options)
    window.addEventListener('scroll', hide, options)
    window.addEventListener('resize', hide, options)
    return () => { controller.abort(); tip.remove() }
  }, [])
  return null
}

export function IconButton({ label, children, className = '', ...props }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'> & { label: string; children: ReactNode }) {
  return <ActionButton className={`icon-button ${className}`} {...tooltip(label)} {...props}>{children}</ActionButton>
}

export function Input(props: InputHTMLAttributes<HTMLInputElement>) { return <input className={`input ${props.className || ''}`} {...props} /> }
export function Textarea(props: ComponentPropsWithRef<'textarea'>) { return <textarea className={`textarea ${props.className || ''}`} {...props} /> }

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>
}

export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'teal' | 'amber' | 'red' | 'blue' }) {
  return <span className={`badge badge-${tone}`}>{children}</span>
}

export function EmptyState({ icon, title, text, action }: { icon: ReactNode; title: string; text: string; action?: ReactNode }) {
  return <div className="empty-state"><div className="empty-icon">{icon}</div><h3>{title}</h3><p>{text}</p>{action}</div>
}

export function Modal({ title, children, onClose, footer }: { title: string; children: ReactNode; onClose: () => void; footer?: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const label = useId()
  const [error, setError] = useState('')
  useLayoutEffect(() => {
    const el = dialog.current!
    el.showModal()
    const show = (event: Event) => {
      if (el.contains(document.activeElement)) setError((event as CustomEvent<string>).detail)
    }
    window.addEventListener('novelweaver:error', show)
    return () => {
      window.removeEventListener('novelweaver:error', show)
      el.close()
    }
  }, [])
  return <dialog className="modal" ref={dialog} aria-labelledby={label}
    onCancel={e => { e.preventDefault(); onClose() }}
    onClick={event => {
      if (event.target !== event.currentTarget) return
      const rect = event.currentTarget.getBoundingClientRect()
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose()
    }}>
    <header><h1 id={label}>{title}</h1><IconButton label="关闭" onClick={onClose}><X size={18} /></IconButton></header>
    <div className="modal-body">{children}</div>
    {error && <div className="form-error" role="alert">{error}<Button variant="ghost" onClick={() => setError('')}>知道了</Button></div>}
    {footer && <footer>{footer}</footer>}
  </dialog>
}

export function LoadingState({ label = '正在处理' }: { label?: string }) {
  return <div className="loading-state" role="status"><Loader2 className="spin" size={18} /><span>{label}</span><i><b /><b /><b /></i></div>
}

type HastNode = { type: string; value?: string; tagName?: string; properties?: Record<string, unknown>; children?: HastNode[] }

// 把正文中的 [Rn] 标记替换为可悬停的引用芯片：title 提示对应证据的摘要与原文片段，
// 编号越界时明确提示"不在上下文快照中"，让伪造接地在前端即可辨识。
function rehypeCitationChips(summaries: string[]) {
  const pattern = /\[R(\d+)\]/g
  const walk = (node: HastNode) => {
    if (!node.children) return
    node.children = node.children.flatMap((child) => {
      if (child.type === 'text' && typeof child.value === 'string' && child.value.includes('[R')) {
        const parts: HastNode[] = []
        let last = 0
        for (const match of child.value.matchAll(pattern)) {
          const index = Number(match[1])
          if (match.index === undefined) continue
          if (match.index > last) parts.push({ type: 'text', value: child.value.slice(last, match.index) })
          const summary = summaries[index - 1]
          parts.push({
            type: 'element', tagName: 'span',
            properties: { className: ['ref-chip'], title: `R${index} · ${summary || '该编号不在本次上下文快照中（可疑引用）'}` },
            children: [{ type: 'text', value: match[0] }],
          })
          last = match.index + match[0].length
        }
        if (last < child.value.length) parts.push({ type: 'text', value: child.value.slice(last) })
        return parts
      }
      walk(child)
      return [child]
    })
  }
  return () => (tree: HastNode) => walk(tree)
}

export function MarkdownLike({ text, citations }: { text: string; citations?: Array<{ summary?: string; content?: string }> }) {
  const summaries = (citations || []).map((hit) => `${hit.summary || ''}${hit.content ? `｜${hit.content.slice(0, 160)}` : ''}`)
  if (citations?.length) return <div className="generated-content"><ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeCitationChips(summaries)]}>{text}</ReactMarkdown></div>
  return <div className="generated-content"><ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown></div>
}
