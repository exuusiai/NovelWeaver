import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { creationNotice, generate } from './creation'
import { api, reportError } from './api'
import type { Project } from './types'

type BootstrapInput = { prompt: string; reference: string; suggestTitle: boolean }
type Bootstrap = { status: 'running' | 'done' | 'error'; message: string; retry?: () => void }

interface ProjectContextValue {
  projects: Project[]
  projectId: string
  project?: Project
  loading: boolean
  setProjectId: (id: string) => void
  reloadProjects: () => Promise<void>
  addProject: (project: Project, input?: BootstrapInput) => void
  bootstrap?: Bootstrap
  dismissBootstrap: () => void
}

const ProjectContext = createContext<ProjectContextValue | null>(null)

export function ProjectProvider({ children }: { children: ReactNode }) {
  const [projects, setProjects] = useState<Project[]>([])
  const [projectId, setProjectIdState] = useState(localStorage.getItem('novelweaver.project') || '')
  const [jobs, setJobs] = useState<Record<string, Bootstrap | undefined>>({})
  const [loadFailed, setLoadFailed] = useState(false)
  const [loading, setLoading] = useState(true)

  const version = useRef(0)
  const reloadProjects = useCallback(async () => {
    const token = ++version.current
    const rows = await api<Project[]>('/api/projects', { cache: 'no-store' }).catch(error => {
      if (token === version.current) throw error
    })
    if (!rows || token !== version.current) return
    setProjects(rows)
    setLoadFailed(false)
    setProjectIdState(current => rows.some(row => row.id === current) ? current : rows[0]?.id || '')
    setLoading(false)
  }, [])

  const initialLoad = () => reloadProjects().catch(error => { setLoadFailed(true); reportError(error) })
  useEffect(() => { void initialLoad() }, [])

  useEffect(() => {
    if (loading) return
    if (projectId) localStorage.setItem('novelweaver.project', projectId)
    else localStorage.removeItem('novelweaver.project')
  }, [projectId, loading])

  const setProjectId = (id: string) => {
    setProjectIdState(id)
    localStorage.setItem('novelweaver.project', id)
  }

  // Initialization can outlive the shelf and the active project. Retry on the same ID.
  const initialize = async (id: string, input: BootstrapInput) => {
    const update = (job: Bootstrap) => setJobs(all => ({ ...all, [id]: job }))
    update({ status: 'running', message: '正在编织世界观与故事线…' })
    try {
      const result = await generate(id, 'bootstrap', input)
      update({ status: 'done', message: creationNotice(result) })
      await reloadProjects().catch(reportError)
    } catch (error) {
      update({ status: 'error', message: '项目已保留。' + (error as Error).message, retry: () => void initialize(id, input) })
    }
  }
  const addProject = (project: Project, input?: BootstrapInput) => {
    ++version.current
    setProjects(rows => [project, ...rows.filter(row => row.id !== project.id)])
    setProjectId(project.id)
    if (input) void initialize(project.id, input)
  }
  const value = useMemo(() => ({
    projects, projectId, project: projects.find(row => row.id === projectId), loading, setProjectId, reloadProjects,
    addProject, bootstrap: jobs[projectId], dismissBootstrap: () => setJobs(all => ({ ...all, [projectId]: undefined })),
  }), [projects, projectId, loading, jobs])
  if (loadFailed) return <div role="alert">项目列表读取失败。<button onClick={initialLoad}>重试</button></div>
  return <ProjectContext.Provider value={value}>{children}</ProjectContext.Provider>
}

export function useProject() {
  const value = useContext(ProjectContext)
  if (!value) throw new Error('ProjectProvider is missing')
  return value
}
