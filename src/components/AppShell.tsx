import { ActivityIcon, analysisPath, useActivities } from '../activity-context'
import { useDensity } from '../density-context'
import { GuideContext, OnboardingTour, type Guide } from './OnboardingTour'
import { useEffect, useState } from 'react'
import { NavLink, useLocation, useNavigate } from 'react-router-dom'
import {
  House, ArrowLeft, BookOpenText, Boxes, BrainCircuit, ChevronDown, CircleGauge, CornerDownLeft,
  FileUp, Layers, ListChecks, Network, Menu, PanelLeftClose, PenLine, Pin, PinOff, Plus, Search, Settings, ShieldCheck, Sparkles,
} from 'lucide-react'
import { useProject } from '../project-context'
import { Button, LoadingState, ControlTooltip, tooltip } from './ui'
import { api, patch, reportError, userMessage } from '../api'
import { transition } from '../flow'
import { ProjectSpine } from './ProjectSpine'
import type { LongFormat } from '../types'

import { longFormat, longFormats } from '../../shared/formats'
import { modes } from '../formats'

function navigation(mode: typeof modes[LongFormat]) {
  return [
    ['/overview', '总览看板', CircleGauge],
    ['/storyline', '大纲与故事线', Layers],
    ['/write', mode.write, PenLine],
    ['/bible', mode.bible, Boxes],
    ['/graph', '关系图', Network],
    ['/memory', '记忆', BrainCircuit],
    ['/review', '分析与审查', ShieldCheck],
    ['/settings', '设置', Settings],
  ] as const
}

const subtitles: Record<string, string> = {
  '/overview': '把今天的创作推进到下一步',
  '/graph': '人物、势力、地点与事件因果的可视化网络',
  '/memory': '搜索原文证据并检查上下文召回',
  '/review': '检查故事连续性，提取正文中的人物、事件与事实',
  '/settings': '配置模型、导入导出与项目基线',
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const { routes } = useActivities()
  const hubEntries = [routes['/review'], routes[analysisPath]].filter(Boolean)
  const hubActivity = { running: hubEntries.flatMap(entry => entry.running), unread: hubEntries.some(entry => entry.unread) }
  const navTarget = (path: string) => {
    if (path === '/review') {
      const tab = hubEntries.find(entry => entry.unread) ?? hubEntries.find(entry => entry.running.length || entry.paused)
      return path + (tab?.location.search ?? '')
    }
    const entry = routes[path]
    return entry && (entry.running.length || entry.unread || entry.paused) ? path + entry.location.search : path
  }
  const { projects, loading, projectId, project, setProjectId, reloadProjects } = useProject()
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('novelweaver.sidebar.collapsed') === '1')
  const [pinned, setPinned] = useState(() => localStorage.getItem('novelweaver.sidebar.pinned') !== '0')
  const [actionError, setActionError] = useState('')
  const [modelStatus, setModelStatus] = useState<{ configured: boolean; model: string; verifiedAt?: string; lastProbeError?: string } | null>(null)
  const location = useLocation()
  const navigate = useNavigate()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [paletteQuery, setPaletteQuery] = useState('')
  const [paletteIndex, setPaletteIndex] = useState(0)
  const home = location.pathname === '/'
  const { density, setDensity } = useDensity()
  const lite = !home && density === 'lite'
  const [guide, setGuide] = useState<Guide | null>(null)
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width: 860px)').matches)
  useEffect(() => {
    const media = matchMedia('(max-width: 860px)')
    const update = () => setNarrow(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  const sidebarLabel = (label: string, hint = label) => ({
    'aria-label': label,
    'data-tooltip': !home && !lite && (collapsed || narrow) ? hint : undefined,
  })
  const [switching, setSwitching] = useState(false)
  const active = longFormat(project?.format_type)
  const mode = modes[active]
  const nav = navigation(mode)
  const title = home ? '创作首页' : nav.find(([path]) => path === location.pathname)?.[1] || 'NovelWeaver'
  useEffect(() => { document.title = [title, !home && project?.name, 'NovelWeaver'].filter(Boolean).join(' · ') }, [title, home, project?.name])
  const subtitle = ['/storyline', '/write', '/bible'].includes(location.pathname)
    ? `${project?.name || mode.label} · ${mode.structure}` : subtitles[location.pathname]

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setPaletteOpen((open) => !open); setPaletteQuery(''); setPaletteIndex(0) }
      if (event.key === 'Escape') setPaletteOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  useEffect(() => { localStorage.setItem('novelweaver.sidebar.collapsed', collapsed ? '1' : '0') }, [collapsed])
  useEffect(() => { localStorage.setItem('novelweaver.sidebar.pinned', pinned ? '1' : '0') }, [pinned])
  useEffect(() => {
    let active = true
    const refresh = () => api<typeof modelStatus>('/api/model')
      .then(status => { if (active) setModelStatus(status) })
      .catch(error => { if (active) { setModelStatus(null); reportError(error) } })
    const show = (event: Event) => {
      if (!document.querySelector('dialog.modal[open]')) setActionError((event as CustomEvent<string>).detail)
    }
    window.addEventListener('novelweaver:error', show)
    window.addEventListener('novelweaver:model', refresh)
    void refresh()
    return () => {
      active = false
      window.removeEventListener('novelweaver:error', show)
      window.removeEventListener('novelweaver:model', refresh)
    }
  }, [location.pathname])
  const modelName = modelStatus?.model
  const statusLabel = !modelStatus ? '模型状态待查询' : !modelStatus.configured ? '本地规则模式'
    : modelStatus.lastProbeError ? '连接测试失败' : modelStatus.verifiedAt ? modelName + ' 已连接' : modelName + ' 已配置'


  const paletteItems = (() => {
    const items: Array<{ key: string; label: string; hint: string; icon: typeof Search; run: () => void }> = []
    const q = paletteQuery.trim()
    if (q) items.push({ key: 'search', label: `在项目记忆中搜索「${q}」`, hint: '记忆实验室', icon: Search, run: () => navigate(`/memory?q=${encodeURIComponent(q)}`) })
    for (const [to, label, Icon] of [['/', '创作首页', House] as const, ...nav]) {
      if (q && !label.includes(q) && !to.includes(q.toLowerCase())) continue
      items.push({ key: `nav-${to}`, label, hint: `前往${label}`, icon: Icon, run: () => navigate(navTarget(to)) })
    }
    if (!q) {
      items.push({ key: 'act-import', label: '导入文稿', hint: '总览 · 预览后写入', icon: FileUp, run: () => navigate('/overview') })
      items.push({ key: 'act-review', label: '运行连续性审查', hint: '分析与审查', icon: ListChecks, run: () => navigate('/review') })
      items.push({ key: 'act-write', label: '继续写作', hint: mode.write, icon: PenLine, run: () => navigate('/write') })
    }
    return items
  })()

  const runPaletteItem = (index: number) => {
    const item = paletteItems[index]
    if (!item) return
    setPaletteOpen(false)
    item.run()
  }

  const backHome = (create = false) => transition('shelf', () => {
    navigate(create ? '/?new=' + active : '/')
    window.scrollTo(0, 0)
    if (!create) requestAnimationFrame(() => document.querySelector<HTMLElement>('.new-book')?.focus())
  })

  const switchFormat = async (formatType: LongFormat) => {
    if (!projectId || active === formatType) return
    if (!window.confirm(`将《${project?.name}》的体裁改为${modes[formatType].label}？现有内容会保留，后续生成将使用新体裁。`)) return
    setSwitching(true)
    try {
      await patch(`/api/projects/${projectId}/format`, { formatType })
      await reloadProjects()
    } finally { setSwitching(false) }
  }

  const sidebarMode = home || lite ? 'shelf-shell' : collapsed ? 'sidebar-collapsed' : pinned ? 'sidebar-pinned' : 'sidebar-floating'
  return <div className={`app-shell ${sidebarMode}`} data-density={home ? undefined : density}>
    <ControlTooltip />
    <aside className="sidebar">
      <NavLink to="/" end className="brand" {...sidebarLabel('返回书架与创作首页', '返回书架')} onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button) return
        event.preventDefault()
        backHome()
      }}>
        <div className="brand-mark"><BookOpenText size={19} strokeWidth={1.8} /></div>
        <div className="brand-copy">
          <div className="brand-line">
            <strong>NovelWeaver</strong>
            <span className="brand-hint" aria-hidden="true"><ArrowLeft size={13} />书架</span>
          </div>
          {!home && !lite && project ? <ProjectSpine project={project} compact /> : <span className="brand-subtitle">叙事创作工作台</span>}
        </div>
      </NavLink>
      {!home && !lite && <>
        <div className="project-switcher">
          <label htmlFor="active-project">当前项目</label>
          <div className="project-select-wrap"><select id="active-project" disabled={!projects.length} value={projectId} onChange={(event) => setProjectId(event.target.value)}>{projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select><ChevronDown size={15} /></div>
          <button className="new-project" onClick={() => backHome(true)}><Plus size={15} /> 新建项目</button>
        </div>
        <nav aria-label="项目工作区">{nav.map(([to, label, Icon]) => <NavLink key={to} to={navTarget(to)} {...sidebarLabel(label)}><ActivityIcon entry={to === '/review' ? hubActivity : routes[to]}><Icon size={18} /></ActivityIcon><span>{label}</span>{to === '/review' && (project?.open_review_count ?? 0) > 0 && <b>{project?.open_review_count}</b>}</NavLink>)}</nav>
        <div className="sidebar-foot"><div className={`model-dot ${modelStatus?.verifiedAt ? '' : 'warning'}`} /><span>{statusLabel}</span><button className="sidebar-pin" onClick={() => setPinned((value) => !value)} {...sidebarLabel(pinned ? '取消固定左侧栏' : '固定左侧栏')}>{pinned ? <Pin size={15} /> : <PinOff size={15} />}</button></div>
      </>}
    </aside>
    <main className="main-area">
      <header className="topbar">
        <button className="collapse-button" onClick={() => setCollapsed((value) => !value)} {...tooltip(collapsed ? '展开侧栏' : '收起侧栏')}>{collapsed ? <Menu size={19} /> : <PanelLeftClose size={19} />}</button>
        <div className="page-heading"><h1 tabIndex={-1}>{lite && project ? project.name : title}</h1>{subtitle && <p>{subtitle}</p>}</div>
        <div className="top-actions">
          {!home && <div className="density-switch" role="group" aria-label="视图密度">
            {(['lite', 'work'] as const).map(value => {
              const label = value === 'lite' ? '轻聊态' : '工作台'
              return <button key={value} {...tooltip(label + (value === 'lite' ? ' · 极简心流' : ' · 深度掌控'))}
                aria-pressed={density === value} onClick={() => {
                  if (density === value) return
                  if (value === 'work') setGuide(null)
                  setDensity(value)
                }}>{label}</button>
            })}
          </div>}
          <OnboardingTour onStart={setGuide} />
          {!home && !lite && projectId && <div className="format-pill-switch" role="group" aria-label="创作体裁模式">
            {longFormats.map(id => <button key={id} {...tooltip(modes[id].label)} disabled={switching} aria-pressed={active === id}
              className={active === id ? 'active' : ''} onClick={() => void switchFormat(id).catch(reportError)}>{modes[id].short}</button>)}
          </div>}
          {!home && !lite && <><button className="mobile-project-add" onClick={() => backHome(true)} {...tooltip('新建项目')}><Plus size={16} /></button><select className="mobile-project-select" disabled={!projects.length} value={projectId} onChange={(event) => setProjectId(event.target.value)} aria-label="切换项目">{projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></>}
          <button className="command-search" {...tooltip('搜索项目记忆与命令（⌘ K）')} onClick={() => { setPaletteOpen(true); setPaletteQuery(''); setPaletteIndex(0) }}><Search size={16} /><span>搜索项目记忆</span><kbd>⌘ K</kbd></button><button onClick={() => navigate('/settings')} className={`ai-status ${modelStatus?.verifiedAt ? '' : 'warning'}`} {...tooltip(modelStatus?.lastProbeError ? userMessage(modelStatus.lastProbeError) : statusLabel + ' · 打开设置')}><Sparkles size={15} /> {statusLabel}</button></div>
      </header>
      {loading ? <LoadingState label="正在读取项目…" /> : home || projectId ? <GuideContext.Provider value={guide}>{children}</GuideContext.Provider> : <div className="no-project"><BookOpenText size={34} /><h2>先创建一个故事项目</h2><p>从零构思，或创建后导入已有文稿。</p><Button onClick={() => navigate('/')}>前往创作首页</Button></div>}
    </main>
    {actionError && <div role="alert" className="saved-toast error action-error"><span>{actionError}</span><Button variant="ghost" onClick={() => setActionError('')}>关闭</Button></div>}
    {paletteOpen && <div className="palette-backdrop" onMouseDown={(event) => { if (event.currentTarget === event.target) setPaletteOpen(false) }}>
      <section className="palette" role="dialog" aria-modal="true" aria-label="命令面板">
        <div className="palette-input"><Search size={16} /><input
          autoFocus value={paletteQuery} placeholder="搜索记忆、跳转页面或执行操作…"
          onChange={(event) => { setPaletteQuery(event.target.value); setPaletteIndex(0) }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') { event.preventDefault(); setPaletteIndex((index) => Math.min(index + 1, paletteItems.length - 1)) }
            else if (event.key === 'ArrowUp') { event.preventDefault(); setPaletteIndex((index) => Math.max(index - 1, 0)) }
            else if (event.key === 'Enter') { event.preventDefault(); runPaletteItem(paletteIndex) }
          }} /><kbd>Esc</kbd></div>
        <div className="palette-list">{paletteItems.length ? paletteItems.map((item, index) => (
          <button key={item.key} className={index === paletteIndex ? 'active' : ''} onMouseEnter={() => setPaletteIndex(index)} onClick={() => runPaletteItem(index)}>
            <item.icon size={16} /><span>{item.label}</span><small>{item.hint}</small>{index === paletteIndex && <CornerDownLeft size={13} />}
          </button>)) : <p className="palette-empty">没有匹配的命令或页面</p>}</div>
        <footer><span><kbd>↑</kbd><kbd>↓</kbd> 选择</span><span><kbd>↵</kbd> 执行</span><span><kbd>Esc</kbd> 关闭</span></footer>
      </section>
    </div>}
  </div>
}
