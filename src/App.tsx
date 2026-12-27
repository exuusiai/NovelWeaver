import { DensityProvider } from './density-context'
import { ActivityProvider, ActivityViews, ActivityIcon, activityKey, analysisPath, useActivities } from './activity-context'
import { lazy, Suspense } from 'react'
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { Loader2 } from 'lucide-react'
import { ProjectProvider } from './project-context'
import { AppShell } from './components/AppShell'

const CreateHome = lazy(() => import('./pages/CreateHome'))
const Dashboard = lazy(() => import('./pages/Dashboard').then((m) => ({ default: m.Dashboard })))
const WritingStudio = lazy(() => import('./pages/WritingStudio').then((m) => ({ default: m.WritingStudio })))
const PlotBoard = lazy(() => import('./pages/PlotBoard').then((m) => ({ default: m.PlotBoard })))
const WorldBible = lazy(() => import('./pages/WorldBible').then((m) => ({ default: m.WorldBible })))
const MemoryLab = lazy(() => import('./pages/MemoryLab').then((m) => ({ default: m.MemoryLab })))
const ReviewCenter = lazy(() => import('./pages/ReviewCenter').then((m) => ({ default: m.ReviewCenter })))
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })))
const AnalysisCenter = lazy(() => import('./pages/AnalysisCenter').then((m) => ({ default: m.AnalysisCenter })))
const StoryGraph = lazy(() => import('./pages/StoryGraph').then((m) => ({ default: m.StoryGraph })))

function LegacyAnalysis() {
  const location = useLocation()
  const params = new URLSearchParams(location.search)
  params.set('tab', 'analysis')
  return <Navigate to={{ pathname: '/review', search: params.toString(), hash: location.hash }} state={location.state} replace />
}

function ReviewHub() {
  const navigate = useNavigate()
  const active = activityKey(useLocation())
  const { routes } = useActivities()
  return <>
    <nav className="segmented hub-tabs" aria-label="分析与审查">
      {[[ '/review', '一致性审查' ], [analysisPath, '正文解析与抽取']].map(([path, label]) =>
        <button key={path} aria-label={label} className={active === path ? 'active' : ''} aria-pressed={active === path} onClick={() => navigate(path)}>
          {label}<ActivityIcon entry={routes[path]}>{null}</ActivityIcon>
        </button>)}
    </nav>
    <Suspense fallback={<RouteLoading />}>{active === analysisPath ? <AnalysisCenter /> : <ReviewCenter />}</Suspense>
  </>
}

function RouteLoading() {
  return <div className="route-loading"><Loader2 className="spin" size={22} /><span>正在加载页面…</span></div>
}

export default function App() {
  return <BrowserRouter useTransitions={false}>
    <DensityProvider><ProjectProvider>
      <ActivityProvider>
        <AppShell><ActivityViews render={location =>
          <Routes location={location}>
            <Route index element={<Suspense fallback={<RouteLoading />}><CreateHome /></Suspense>} />
            <Route path="overview" element={<Suspense fallback={<RouteLoading />}><Dashboard /></Suspense>} />
            <Route path="storyline" element={<Suspense fallback={<RouteLoading />}><PlotBoard /></Suspense>} />
            <Route path="write" element={<Suspense fallback={<RouteLoading />}><WritingStudio /></Suspense>} />
            <Route path="plot" element={<Navigate to="/storyline" replace />} />
            <Route path="bible" element={<Suspense fallback={<RouteLoading />}><WorldBible /></Suspense>} />
            <Route path="graph" element={<Suspense fallback={<RouteLoading />}><StoryGraph /></Suspense>} />
            <Route path="memory" element={<Suspense fallback={<RouteLoading />}><MemoryLab /></Suspense>} />
            <Route path="analysis" element={<LegacyAnalysis />} />
            <Route path="review" element={<ReviewHub />} />
            <Route path="settings" element={<Suspense fallback={<RouteLoading />}><SettingsPage /></Suspense>} />
          </Routes>
        } /></AppShell>
      </ActivityProvider>
    </ProjectProvider></DensityProvider>
  </BrowserRouter>
}
