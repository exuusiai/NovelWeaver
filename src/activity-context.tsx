import { createContext, useCallback, useContext, useLayoutEffect, useReducer, useRef, type ReactNode } from 'react'
import { useLocation, type Location } from 'react-router-dom'
import { useProject } from './project-context'

type Entry = { location: Location; running: AbortController[]; unread: boolean; paused: boolean }
type State = { current: string; routes: Record<string, Entry> }
type Action =
  | { type: 'reset'; path: string }
  | { type: 'visit'; path: string }
  | { type: 'start'; location: Location; controller: AbortController }
  | { type: 'finish'; path: string; controller: AbortController }

export function activityReducer(state: State, action: Action): State {
  if (action.type === 'reset') return { current: action.path, routes: {} }
  const routes = { ...state.routes }
  if (action.type === 'visit') {
    const entry = routes[action.path]
    if (entry) routes[action.path] = { ...entry, unread: false }
    return { current: action.path, routes }
  }
  if (action.type === 'start') {
    const path = action.location.pathname
    const running = [...(routes[path]?.running ?? []), action.controller]
    routes[path] = { location: action.location, running,
      unread: state.current !== path && Boolean(routes[path]?.unread), paused: false }
  } else {
    const entry = routes[action.path]
    if (!entry?.running.includes(action.controller)) return state
    const running = entry.running.filter(c => c !== action.controller)
    const paused = action.controller.signal.aborted
    routes[action.path] = { ...entry, running, paused: entry.paused || paused,
      unread: entry.unread || (!paused && state.current !== action.path) }
  }
  return { ...state, routes }
}

const Activity = createContext<{
  routes: State['routes']
  dispatch: React.Dispatch<Action>
} | null>(null)

export function ActivityProvider({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  const { projectId } = useProject()
  const project = useRef(projectId)
  const [state, dispatch] = useReducer(activityReducer, { current: pathname, routes: {} })
  useLayoutEffect(() => {
    dispatch({ type: project.current === projectId ? 'visit' : 'reset', path: pathname })
    project.current = projectId
  }, [pathname, projectId])
  return <Activity.Provider value={{ routes: state.routes, dispatch }}>{children}</Activity.Provider>
}

export function useActivities() {
  const value = useContext(Activity)
  if (!value) throw new Error('Missing activity provider')
  return value
}

// Render the same keyed route with its original search parameters while away.
// Keeping the component mounted preserves editor state, streaming callbacks,
// and the actual partial draft without cloning manuscript data on each delta.
export function ActivityViews({ render }: { render: (location: Location) => ReactNode }) {
  const location = useLocation()
  const { routes } = useActivities()
  const { projectId } = useProject()
  const views = Object.values(routes)
    .filter(entry => entry.running.length || entry.unread || entry.paused)
    .map(entry => entry.location)
    .filter(item => item.pathname !== location.pathname)
  views.push(location)
  return views.map(item => <div key={item.pathname === '/' ? 'home' : projectId + item.pathname} className="page-container" hidden={item !== location}>
    {render(item)}
  </div>)
}

export function useActivity() {
  const location = useLocation()
  const { dispatch } = useActivities()
  const current = useRef<AbortController | null>(null)
  const pause = useCallback(() => current.current?.abort(), [])
  const run = async (work: (controller: AbortController) => Promise<void>) => {
    if (current.current) return
    const controller = new AbortController()
    current.current = controller
    dispatch({ type: 'start', location, controller })
    try {
      await work(controller)
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      current.current = null
      dispatch({ type: 'finish', path: location.pathname, controller })
    }
  }
  return { run, pause }
}

// Durable server jobs already have their own polling and pause protocol.
export function useJobActivity(active: boolean, domain?: string) {
  const source = useLocation()
  // Imports and graph actions also belong to the analysis center. Mount its
  // own polling view with a clean URL, independent of the initiating page.
  const location = domain ? { ...source, pathname: domain, search: '', hash: '', state: null } : source
  const { dispatch } = useActivities()
  useLayoutEffect(() => {
    if (!active) return
    const controller = new AbortController()
    dispatch({ type: 'start', location, controller })
    return () => dispatch({ type: 'finish', path: location.pathname, controller })
  }, [active, dispatch, location.pathname])
}

export function ActivityIcon({ entry, children }: { entry?: Entry; children: ReactNode }) {
  return <i className="activity-icon">{children}
    {entry?.running.length ? <i role="status" aria-label="任务运行中" className="activity-spinner" />
      : entry?.unread ? <i role="status" aria-label="任务已结束，尚未查看" className="activity-dot" /> : null}
  </i>
}
