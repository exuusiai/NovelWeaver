import { flushSync } from 'react-dom'

export const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

// Scope shared names to a single transition, including fast reversals.
let current: ViewTransition | undefined
export function transition(kind: 'open' | 'close' | 'dock' | 'shelf' | 'zen' | 'density', update: () => void) {
  const render = () => flushSync(update)
  current?.skipTransition()
  if (!document.startViewTransition || reduceMotion()) return render()
  const root = document.documentElement
  root.dataset.flow = kind
  const view = document.startViewTransition(render)
  // Escape or a quick reversal can skip the animation before its first frame.
  // The DOM update still runs and finished still owns the cleanup.
  void view.ready.catch(error => {
    if (error.name !== 'AbortError') throw error
  })
  current = view
  const skip = (e: KeyboardEvent) => { if (e.key === 'Escape') view.skipTransition() }
  document.addEventListener('keydown', skip)
  void view.finished.finally(() => {
    document.removeEventListener('keydown', skip)
    if (current === view) {
      current = undefined
      delete root.dataset.flow
    }
  })
}
