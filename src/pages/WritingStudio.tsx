import { arcBadges, chapterArcRoles } from '../../shared/planning'
import { analysisPath } from '../activity-context'
import { useDensity } from '../density-context'
import { GuideContext, GuideRibbon } from '../components/OnboardingTour'
import { SlopRadar, type RevisionTarget } from '../components/SlopRadar'
import { chapterGoal } from '../../shared/prose'
import { useActivity } from '../activity-context'
import { ScriptPreview } from '../components/Screenplay'
import { chapterNumber, plannedUnitWords } from '../../shared/formats'
import { CopyCandidate, WriteCandidate } from '../components/WriteCandidate'
import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Maximize2, Type, PanelLeftClose, PanelLeftOpen, GripVertical, Bookmark, BookmarkCheck, BookOpen, Check, ChevronDown, Copy, EyeOff, ChevronLeft, ChevronRight, Eye, FilePlus2, Filter, FolderPlus, History, ListTree, Loader2, PanelRightClose, Pencil, Pin, PinOff, RotateCcw, Save, ShieldAlert, Sparkles, Target, Trash2, WandSparkles } from 'lucide-react'
import { flushSync } from 'react-dom'
import { transition } from '../flow'
import { SelectionActions } from '../components/SelectionActions'
import { HarnessPanel, type RevisionHandle } from '../components/HarnessPanel'
import { SuperAgentCopilot } from '../components/SuperAgentCopilot'
import { TaskPanel } from '../components/TaskPanel'
import { DiffView } from '../components/DiffView'
import { api, copyText, patch, post, remove, reportError, requireCandidate, streamEvents } from '../api'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useProject } from '../project-context'
import type { Chapter, ChapterHistory, ContextReport, FormatType, GenerationResult, PrecheckIssue, StoryBeat, Volume } from '../types'
import { Badge, Button, EmptyState, Field, IconButton, Input, LoadingState, MarkdownLike, Modal, Textarea, tooltip } from '../components/ui'

const defaultPrompt = '根据当前细纲，生成下一场景；保持视角和既有设定，不新增未经确认的能力。'
const snapshotOf = (chapter: Chapter) => JSON.stringify([chapter.title, chapter.content, chapter.summary, chapter.pov, chapter.status, chapter.target_words, chapter.detailed_outline || ''])
const cleanGeneratedProse = (output: string) => output
  .replace(/^#.*\n/, '')
  .replace(/\s*\[R\d+\]/g, '')
  .replace(/[ \t]{2,}/g, ' ')
const variantLabel = (index: number) => `版本 ${String.fromCharCode(65 + index)}`

// 只剥离本地规则引擎的整段元数据说明——用锚定首尾的白名单，绝不用宽泛正则匹配正文。
// 之前 "本地/以上是" 的模糊匹配曾把 "他是本地人" 和 "以上是我知道的全部" 当产品说明删掉。
const localModeDisclaimer = /^>\s*本(?:地|地模式|地规则)模式只生成[\s\S]*?(?:配置模型 API 后[\s\S]*?完整草稿。|具体内容。)/gm
const cleanAdoptable = (output: string) => cleanGeneratedProse(output)
  .replace(localModeDisclaimer, '')
  .replace(/^>\s*本(?:地|地模式)模式[\s\S]*?(?:配置模型后[^\n]*|\n\n)/gm, '')
  .trim()

// Preserve the streaming editor and durable job pollers across copilot tabs.
function CopilotPanel({ visible, children }: { visible: boolean; children: React.ReactNode }) {
  const [visited, setVisited] = useState(visible)
  useEffect(() => { if (visible) setVisited(true) }, [visible])
  if (!visited && !visible) return null
  return <div style={{ display: visible ? 'contents' : 'none' }}>{children}</div>
}

export function WritingStudio() {
  const { projectId, project, reloadProjects, bootstrap } = useProject()
  const lite = useDensity().density === 'lite'
  const tour = useContext(GuideContext)
  const [step, setStep] = useState(1)
  const initializing = bootstrap?.status === 'running'
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const activeBeatId = searchParams.get('beatId') || ''
  const queryChapterId = searchParams.get('chapterId') || ''
  const formatType = (project?.format_type || 'novel') as FormatType
  const isGame = formatType === 'game_script'
  const isScriptFormat = formatType === 'screenplay' || formatType === 'short_drama'
  const hasScriptPreview = isScriptFormat || isGame
  const scriptLabel = isGame ? '文案' : '剧本'
  const unit = isGame ? '任务节点' : isScriptFormat ? '场次' : '章节'
  const [scriptPreview, setScriptPreview] = useState(false)
  const [copilotTab, setCopilotTab] = useState<'super' | 'revise' | 'classic'>('super')
  const [chapters, setChapters] = useState<Chapter[]>([])
  const [volumes, setVolumes] = useState<Volume[]>([])
  const [selectedId, setSelectedId] = useState(queryChapterId || sessionStorage.getItem('novelweaver.chapter') || '')
  const [draft, setDraft] = useState<Chapter | null>(null)
  const guide = tour && tour.chapterId === draft?.id ? tour : null
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [autosave, setAutosave] = useState<'saved' | 'pending' | 'saving' | 'error' | 'copied'>('saved')
  const [beats, setBeats] = useState<StoryBeat[]>([])
  const beat = activeBeatId ? beats.find(b => b.id === activeBeatId)
    : draft ? beats.find(b => b.chapter_id === draft.id) : undefined
  const assistantPanel = useRef<HTMLElement>(null)
  const superAgent = useRef<{ generate: () => void }>(null)
  const [autoWrite, setAutoWrite] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [railOpen, setRailOpen] = useState(() => {
    const saved = localStorage.getItem('novelweaver.rail')
    return saved === null ? innerWidth >= 1380 : saved === '1'
  })
  useEffect(() => {
    const media = matchMedia('(min-width: 1380px)')
    const adjustRail = () => {
      if (localStorage.getItem('novelweaver.rail') === null) setRailOpen(media.matches)
    }
    media.addEventListener('change', adjustRail)
    return () => media.removeEventListener('change', adjustRail)
  }, [])
  const [split, setSplit] = useState(38)
  const panes = useRef<HTMLDivElement>(null)
  const [workOpen, setWorkOpen] = useState(() => Boolean(activeBeatId) || (localStorage.getItem('novelweaver.agent.open') !== '0' && window.innerWidth > 640))
  const [workPinned, setPanelPinned] = useState(() => localStorage.getItem('novelweaver.agent.pinned') !== '0')
  const [liteOpen, setLiteOpen] = useState(true)
  const panelOpen = lite ? liteOpen : workOpen
  const panelPinned = lite || workPinned
  const setPanelOpen = lite ? setLiteOpen : setWorkOpen
  const [prompt, setPrompt] = useState(defaultPrompt)
  const [task, setTask] = useState<'chapter_outline' | 'prose'>('prose')
  const [generating, setGenerating] = useState(false)
  const [generateError, setGenerateError] = useState('')
  const [variants, setVariants] = useState<GenerationResult[]>([])
  const [activeVariant, setActiveVariant] = useState(0)
  const [precheckIssues, setPrecheckIssues] = useState<PrecheckIssue[] | null>(null)
  const [summarizing, setSummarizing] = useState(false)
  const [summaryNotice, setSummaryNotice] = useState('')
  const [bookmarkedOnly, setBookmarkedOnly] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [volumeOpen, setVolumeOpen] = useState(false)
  const [volumeForm, setVolumeForm] = useState({ title: '', summary: '' })
  const [editingVolume, setEditingVolume] = useState<Volume | null>(null)
  const [collapsedVolumes, setCollapsedVolumes] = useState<Set<string>>(new Set())
  const [contextReport, setContextReport] = useState<ContextReport | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [workshopStage, setWorkshopStage] = useState('scan')
  const [metaOpen, setMetaOpen] = useState(false)
  const [outlineExpanded, setOutlineExpanded] = useState(false)
  const [outlineEditing, setOutlineEditing] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyRows, setHistoryRows] = useState<ChapterHistory[]>([])
  const [expandedHistory, setExpandedHistory] = useState('')
  const [reader, setReader] = useState(() => {
    try { return { fontSize: Number(localStorage.getItem('novelweaver.reader.fontSize')) || 15, lineHeight: Number(localStorage.getItem('novelweaver.reader.lineHeight')) || 2, width: Number(localStorage.getItem('novelweaver.reader.width')) || 900 } } catch { return { fontSize: 15, lineHeight: 2, width: 900 } }
  })
  useEffect(() => { try { localStorage.setItem('novelweaver.reader.fontSize', String(reader.fontSize)); localStorage.setItem('novelweaver.reader.lineHeight', String(reader.lineHeight)); localStorage.setItem('novelweaver.reader.width', String(reader.width)) } catch { /* ignore */ } }, [reader])
  const [focusMode, setFocusMode] = useState(false)
  const editor = useRef<HTMLTextAreaElement>(null)
  const revision = useRef<RevisionHandle>(null)
  const [passage, setPassage] = useState<GenerationResult['selectionSnapshot']>()
  const selection = passage?.text.trim() ?? ''
  const [barVisible, setBarVisible] = useState(false)
  const zen = (enabled: boolean) => {
    transition('zen', () => {
      setFocusMode(enabled)
      setScriptPreview(false)
      setBarVisible(false)
    })
  }
  useEffect(() => {
    if (!focusMode) return
    editor.current?.focus()
    const exit = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || document.querySelector('dialog[open], .palette-backdrop')
        || !editor.current?.getClientRects().length) return
      zen(false)
    }
    window.addEventListener('keydown', exit)
    return () => window.removeEventListener('keydown', exit)
  }, [focusMode])
  const setLayout = (ratio: number) => {
    setPanelOpen(true); setPanelPinned(true); setSplit(ratio)
  }
  const resize = (percent: number) => setSplit(Math.max(32, Math.min(70, Math.round(percent))))
  const [readerOpen, setReaderOpen] = useState(false)
  const [compareWith, setCompareWith] = useState('')
  const [compareBase, setCompareBase] = useState('')
  const [historyLoading, setHistoryLoading] = useState(false)

  const draftRef = useRef<Chapter | null>(null)
  const savedSnapshotRef = useRef('')
  const saveRefRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false))
  const expectedUpdatedRef = useRef('')
  const errorSnapshotRef = useRef('')
  const saveInFlight = useRef<Promise<boolean> | null>(null)

  const selectChapter = async (id: string) => {
    if (id === selectedId) return
    if (saveInFlight.current && !await saveInFlight.current) return
    // 切章前先把未保存内容落盘；失败则留在本章并明确提示，绝不静默丢弃
    if (draftRef.current && snapshotOf(draftRef.current) !== savedSnapshotRef.current) {
      const ok = await save()
      if (!ok) { setAdoptionNotice('本章保存失败，未切换章节——内容仍在本页，请点「保存」重试。'); return }
    }
    if (activeBeatId || queryChapterId) setSearchParams({}, { replace: true })
    setSelectedId(id); setVariants([]); setActiveVariant(0)
    setPassage(undefined)  // ④切章清选区：旧章文字不进入新章生成
  }
  const applyDraft = (row: Chapter) => {
    draftRef.current = row
    expectedUpdatedRef.current = row.updated_at || ''
    savedSnapshotRef.current = snapshotOf(row)
    errorSnapshotRef.current = ''
    setAutosave('saved')
    setDraft(row)
  }
  // 本地草稿镜像：保存成功前，正文持续写入 localStorage——保存失败、跨页、
  // 甚至浏览器崩溃，都能从这里恢复。保存成功后镜像即清除。
  const mirrorKey = (chapterId: string) => `novelweaver.draft.${chapterId}`
  const writeMirror = (chapter: Chapter) => {
    try { localStorage.setItem(mirrorKey(chapter.id), JSON.stringify({ title: chapter.title, content: chapter.content, summary: chapter.summary, detailed_outline: chapter.detailed_outline, pov: chapter.pov, target_words: chapter.target_words, status: chapter.status, savedAt: new Date().toISOString() })) } catch { /* 存储满时静默 */ }
  }
  const readMirror = (chapterId: string) => {
    try { return JSON.parse(localStorage.getItem(mirrorKey(chapterId)) || 'null') as (Partial<Pick<Chapter, 'title' | 'content' | 'summary' | 'detailed_outline' | 'pov' | 'target_words' | 'status'>> & { savedAt?: string }) | null } catch { return null }
  }
  const clearMirror = (chapterId: string) => { try { localStorage.removeItem(mirrorKey(chapterId)) } catch { /* ignore */ } }
  const [localDraftNotice, setLocalDraftNotice] = useState<{ savedAt?: string; restore: () => void } | null>(null)

  const discardDraft = () => { draftRef.current = null; savedSnapshotRef.current = ''; errorSnapshotRef.current = ''; setDraft(null) }

  const load = async (preferredId = selectedId, requestedBeat = activeBeatId, signal?: AbortSignal) => {
    const root = `/api/projects/${projectId}`
    const [rows, volumeRows, story] = await Promise.all([
      api<Chapter[]>(root + '/chapters'), api<Volume[]>(root + '/volumes'),
      api<{ beats: StoryBeat[] }>(root + '/beats'),
    ])
    if (signal?.aborted) return
    const target = story.beats.find(b => b.id === requestedBeat)
    if (requestedBeat && !target) throw new Error('节拍不存在，请返回故事线重新选择。')
    const row = target ? rows.find(c => c.id === target.chapter_id)
      : rows.find(c => c.id === preferredId) ?? rows[0]
    if (target?.chapter_id && !row) throw new Error('节拍关联的章节不存在，请在故事线中重新绑定。')
    const dirty = draftRef.current && snapshotOf(draftRef.current) !== savedSnapshotRef.current
    setVolumes(volumeRows)
    setChapters(rows)
    if (dirty && rows.some(c => c.id === draftRef.current?.id)) {
      if (row?.id !== draftRef.current?.id) {
        setSearchParams({}, { replace: true })
        setAdoptionNotice('当前章节仍有未保存的修改，请保存后再切换。')
      }
      return
    }
    setBeats(story.beats)
    setSelectedId(row?.id ?? '')
    if (row) applyDraft(row); else discardDraft()
  }
  useEffect(() => {
    const controller = new AbortController()
    setLoadError('')
    if (activeBeatId || queryChapterId) { setFocusMode(false); setPanelOpen(true); setCopilotTab('super') }
    if (!initializing && (activeBeatId || queryChapterId || !chapters.length)) {
      void load(queryChapterId || selectedId, activeBeatId, controller.signal).catch(error => {
        if (!controller.signal.aborted) setLoadError(error.message)
      })
    }
    return () => controller.abort()
  }, [projectId, activeBeatId, queryChapterId, initializing])
  useEffect(() => { draftRef.current = draft }, [draft])
  useEffect(() => {
    const row = chapters.find((item) => item.id === selectedId)
    if (row) {
      applyDraft(row)
      setMetaOpen(false)
      setOutlineExpanded(false)
      setOutlineEditing(false)
      sessionStorage.setItem('novelweaver.chapter', row.id)
      // 保存失败/未保存时留下的本地草稿镜像：提示作者恢复
      const mirror = readMirror(row.id)
      if (mirror && snapshotOf({ ...row, ...mirror }) !== snapshotOf(row)) {
        setLocalDraftNotice({ savedAt: mirror.savedAt, restore: () => {
          setDraft((current) => current && current.id === row.id ? {
            ...current, title: mirror.title ?? current.title, content: mirror.content ?? current.content,
            summary: mirror.summary ?? current.summary, detailed_outline: mirror.detailed_outline ?? current.detailed_outline,
            pov: mirror.pov ?? current.pov, status: mirror.status ?? current.status, target_words: mirror.target_words ?? current.target_words,
          } : current)
          setLocalDraftNotice(null)
        } })
      } else setLocalDraftNotice(null)
    }
  }, [selectedId, Boolean(chapters.length)])
  useEffect(() => {
    setVariants([]); setActiveVariant(0); setPassage(undefined)
    setPrompt(previous => previous.includes('<<<选中段落>>>') ? defaultPrompt : previous)
    setActionScope(''); setSummaryNotice(''); setGenerateError(''); setAdoptionNotice(null)
    undoAdoptRef.current = null
    setPartial('')
  }, [selectedId])
  useEffect(() => { localStorage.setItem('novelweaver.agent.open', workOpen ? '1' : '0') }, [workOpen])
  useEffect(() => { localStorage.setItem('novelweaver.agent.pinned', workPinned ? '1' : '0') }, [workPinned])
  const previewVersion = useRef(0)
  useEffect(() => { previewVersion.current++; setContextReport(null); setPrecheckIssues(null) }, [prompt, task, draft?.id])
  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => {
      if (draftRef.current && snapshotOf(draftRef.current) !== savedSnapshotRef.current) { event.preventDefault(); event.returnValue = '' }
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [])

  const wordCount = useMemo(() => draft?.content.replace(/\s/g, '').length ?? 0, [draft?.content])
  const roles = useMemo(() => chapterArcRoles(volumes, chapters), [volumes, chapters])
  const arcBadge = (id: string) => {
    const role = roles.get(id)
    return role && arcBadges[role] ? <Badge tone={role === 'finale' ? 'teal' : 'amber'}>{arcBadges[role]}</Badge> : null
  }
  const chapterIndex = chapters.findIndex((chapter) => chapter.id === selectedId)
  const prevChapter = chapterIndex > 0 ? chapters[chapterIndex - 1] : null
  const nextChapter = chapterIndex >= 0 && chapterIndex < chapters.length - 1 ? chapters[chapterIndex + 1] : null
  const visibleChapters = useMemo(() => bookmarkedOnly ? chapters.filter((chapter) => Boolean(chapter.bookmarked)) : chapters, [chapters, bookmarkedOnly])
  const volumeGroups = useMemo(() => volumes.map((volume) => ({ volume, chapters: visibleChapters.filter((chapter) => chapter.volume_id === volume.id).sort((a, b) => (a.volume_order_index ?? a.position) - (b.volume_order_index ?? b.position)) })), [volumes, visibleChapters])

  const save = () => {
    if (!saveInFlight.current) {
      saveInFlight.current = saveOnce().finally(() => { saveInFlight.current = null })
    }
    return saveInFlight.current
  }
  const saveOnce = async (): Promise<boolean> => {
    const current = draftRef.current
    if (!current) return false
    setSaving(true); setSaved(false); setAutosave('saving')
    // 字段级提交：只发真正变化的字段——另一窗口改了正文时，本窗口只改视角
    // 不会把旧正文一并提交（旧稿覆盖新稿的主要通道）
    const baseline = chapters.find((row) => row.id === current.id)
    const changed: Record<string, unknown> = {}
    if (baseline && baseline.title !== current.title) changed.title = current.title
    if (baseline && baseline.content !== current.content) changed.content = current.content
    if (baseline && baseline.summary !== current.summary) changed.summary = current.summary
    if (baseline && baseline.pov !== current.pov) changed.pov = current.pov
    if (baseline && baseline.status !== current.status) changed.status = current.status
    if (baseline && baseline.target_words !== current.target_words) changed.targetWords = current.target_words
    if (baseline && (baseline.detailed_outline || '') !== (current.detailed_outline || '')) changed.detailedOutline = current.detailed_outline || ''
    if (!baseline) { changed.title = current.title; changed.content = current.content; changed.summary = current.summary; changed.pov = current.pov; changed.status = current.status; changed.targetWords = current.target_words; changed.detailedOutline = current.detailed_outline || '' }
    if (expectedUpdatedRef.current) changed.expectedUpdatedAt = expectedUpdatedRef.current
    if (current.revision) changed.baseRevision = current.revision
    const payload = changed
    const snapshot = snapshotOf(current)
    const previousSnapshot = savedSnapshotRef.current
    try {
      const next = await patch<Chapter>(`/api/chapters/${current.id}`, payload)
      // 请求期间可能已切换/修改章节：只有同一章节且内容仍等于已保存快照时才合并
      if (draftRef.current?.id !== current.id) return false
      if (next.updated_at) expectedUpdatedRef.current = next.updated_at
      setChapters((rows) => rows.map((row) => row.id === next.id ? { ...row, ...next } : row))
      const unchanged = snapshotOf(draftRef.current) === snapshot
      const merged = unchanged ? next : {
        ...draftRef.current, revision: next.revision, updated_at: next.updated_at,
        summary: draftRef.current.summary === current.summary ? next.summary : draftRef.current.summary,
      }
      draftRef.current = merged
      savedSnapshotRef.current = snapshotOf(next)
      setDraft(merged)
      if ('content' in changed) void reloadProjects().catch(reportError)
      if (unchanged) clearMirror(current.id)
      else writeMirror(merged)
      errorSnapshotRef.current = ''
      setSaved(unchanged); setAutosave(unchanged ? 'saved' : 'pending')
      window.setTimeout(() => setSaved(false), 1800)
      return unchanged
    } catch (error) {
      savedSnapshotRef.current = previousSnapshot
      errorSnapshotRef.current = snapshot
      setAutosave('error')
      const conflict = (error as { status?: number; conflict?: boolean; serverChapter?: Chapter }).status === 409
      if (conflict) {
        const serverChapter = (error as { serverChapter?: Chapter }).serverChapter
        const choice = window.confirm('此章已在另一窗口修改并保存。\n\n确定 = 用我窗口的版本覆盖（服务器新版本将存入历史）；取消 = 载入服务器版本（我的修改留在本地草稿镜像里）。')
        if (choice && serverChapter?.updated_at) {
          expectedUpdatedRef.current = serverChapter.updated_at
          if (draftRef.current) draftRef.current = { ...draftRef.current, revision: serverChapter.revision }
          return await saveOnce()
        }
        if (serverChapter) {
          const local = draftRef.current
          setChapters(rows => rows.map(row => row.id === current.id ? serverChapter : row))
          if (local) setLocalDraftNotice({ restore: () => {
            setDraft({ ...local, revision: serverChapter.revision, updated_at: serverChapter.updated_at })
            setLocalDraftNotice(null)
          } })
          applyDraft(serverChapter); setAdoptionNotice('已载入另一窗口保存的版本；你的修改保存在本地草稿镜像中，可通过顶部提示恢复。') }
        return false
      }
      setAdoptionNotice('保存失败：' + (error as Error).message)
      return false
    } finally {
      setSaving(false)
    }
  }
  useEffect(() => { saveRefRef.current = save })

  // 站内跨页（设定/剧情/分析…）卸载写作页时：有未保存内容立即落盘。
  // 异步保存不依赖组件存活（patch 已发出即会完成），镜像也已在编辑时写入。
  useEffect(() => () => {
    if (draftRef.current && snapshotOf(draftRef.current) !== savedSnapshotRef.current) void saveRefRef.current()
  }, [])

  useEffect(() => {
    if (!draft) return
    const snapshot = snapshotOf(draft)
    if (snapshot === savedSnapshotRef.current) { setAutosave('saved'); return }
    writeMirror(draft)
    if (snapshot === errorSnapshotRef.current) { setAutosave('error'); return }
    setAutosave('pending')
    const timer = window.setTimeout(() => { void save() }, 2500)
    return () => window.clearTimeout(timer)
  }, [draft])

  const prepareDraft = async () => {
    if (draftRef.current?.id !== draft?.id) return null
    if (saveInFlight.current && !await saveInFlight.current) throw new Error('保存未完成，已保留本地修改。')
    if (draftRef.current?.id !== draft?.id) return null
    if (draftRef.current && snapshotOf(draftRef.current) !== savedSnapshotRef.current && !await saveRefRef.current())
      throw new Error('正文有未保存修改，请先保存。')
    return draftRef.current
  }
  const saveDetailedOutline = async () => {
    if (await prepareDraft()) setOutlineEditing(false)
  }
  const addChapter = async () => {
    // 新建前先落盘当前章：避免"旧章还没保存完就切走"触发草稿恢复流程
    if (draftRef.current && snapshotOf(draftRef.current) !== savedSnapshotRef.current) {
      const ok = await save()
      if (!ok) { setAdoptionNotice('当前章保存失败，已取消新建——请先点「保存」重试或复制正文。'); return }
    }
    const row = await post<Chapter>(`/api/projects/${projectId}/chapters`, { title: `未命名${unit}`, content: '', pov: '', targetWords: plannedUnitWords(project) ?? (isGame ? 1500 : isScriptFormat ? 1200 : 3000), afterChapterId: draft?.id || null })
    if (draft && (activeBeatId || queryChapterId)) setSearchParams({}, { replace: true })
    await load(row.id, '')
  }
  const addVolume = async () => {
    const volume = await post<Volume>(`/api/projects/${projectId}/volumes`, volumeForm)
    setVolumes((rows) => [...rows, volume]); setVolumeForm({ title: '', summary: '' }); setVolumeOpen(false)
  }
  const saveVolume = async () => {
    if (!editingVolume) return
    const next = await patch<Volume>(`/api/volumes/${editingVolume.id}`, { title: editingVolume.title, summary: editingVolume.summary })
    setVolumes((rows) => rows.map((row) => row.id === next.id ? { ...row, ...next } : row)); setEditingVolume(null)
  }
  const deleteVolume = async () => {
    if (!editingVolume) return
    await prepareDraft()
    await remove(`/api/volumes/${editingVolume.id}`); setEditingVolume(null); await load(draft?.id)
  }
  const moveChapter = async (volumeId: string) => {
    if (!draft) return
    await prepareDraft()
    await patch(`/api/chapters/${draft.id}/volume`, { volumeId })
    await load(draft.id)
  }
  const updateMark = async (values: { bookmarked?: boolean; importance?: Chapter['importance']; note?: string; excluded?: boolean }) => {
    if (!draft) return
    const next = await patch<Chapter>(`/api/chapters/${draft.id}/mark`, values)
    setChapters((rows) => rows.map((row) => row.id === next.id ? { ...row, bookmarked: next.bookmarked, importance: next.importance, mark_note: next.mark_note, excluded: next.excluded } : row))
    setDraft((current) => current?.id === next.id ? { ...current, bookmarked: next.bookmarked, importance: next.importance, mark_note: next.mark_note, excluded: next.excluded } : current)
  }
  const deleteChapter = async () => {
    if (!draft) return
    const index = chapters.findIndex((chapter) => chapter.id === draft.id)
    const fallbackId = chapters[index + 1]?.id || chapters[index - 1]?.id || ''
    await remove(`/api/chapters/${draft.id}`)
    clearMirror(draft.id); discardDraft()
    if (activeBeatId || queryChapterId) setSearchParams({}, { replace: true })
    setDeleteOpen(false); await load(fallbackId, '')
  }
  // 具体写作操作：写手点按钮而不是写提示词。每次生成前一句话说明范围。
  const quickActions = [
    { key: 'continue', label: '续写下一场景', build: () => `从当前正文结尾自然续写下一个场景，约 ${Math.round(draft?.target_words ? draft.target_words * 0.3 : 800)} 字，保持现有视角与语气，不要重复已有内容。`, scope: `从结尾续写约${Math.round((draft?.target_words || 3000) * 0.3)}字` },
    { key: 'outline', label: '按细纲写本章', build: () => `按照【本章细纲】从头写作本章正文，目标约 ${draft?.target_words || 3000} 字，覆盖细纲的每个场景，视角与约束遵守上下文。`, scope: `按细纲写全章约${draft?.target_words || 3000}字` },
    { key: 'expand', label: '扩写选中段落', build: () => selection ? `只扩写以下选中段落（增加感官细节与动作，约 400 字，不改变事实，直接返回扩写后的完整段落）：\n<<<选中段落>>>\n${selection}\n<<<结束>>>` : '', scope: '扩写选中段落' },
    { key: 'dialogue', label: '重写对白', build: () => selection ? `只重写以下选中对白（更符合人物口吻与身份，保留信息量，直接返回重写后的完整对白）：\n<<<选中段落>>>\n${selection}\n<<<结束>>>` : '', scope: '重写选中段落' },
    { key: 'compress', label: '压缩描写', build: () => selection ? `把以下选中描写压缩到原来的六成（保留意象与节奏，直接返回压缩后的完整段落）：\n<<<选中段落>>>\n${selection}\n<<<结束>>>` : '', scope: '压缩选中描写' },
  ] as const
  const runQuickAction = (action: { key: string; label: string; build: () => string; scope: string }) => {
    // 选区属于上一章时视为无选区——旧章文字绝不进入当前章的生成提示
    const validSelection = passage && draftRef.current && passage.chapterId === draftRef.current.id
      && draftRef.current.content.slice(passage.start, passage.end) === passage.text
    if (passage && !validSelection) { setPassage(undefined) }
    const prompt = passage && !validSelection ? '' : action.build()
    if (!prompt) { setActionScope(`${action.label}需要先在当前正文中选中要处理的段落。`); return }
    setTask('prose')
    setPrompt(prompt)
    setActionScope(validSelection ? `${action.scope}·选中「${selection.slice(0, 24)}…」` : action.scope)
  }
  const [actionScope, setActionScope] = useState('')

  const [partial, setPartial] = useState('')
  const activity = useActivity()
  const summaryActivity = useActivity()
  const effectivePrompt = (source: Chapter) => task === 'prose' && (!prompt.trim() || prompt === defaultPrompt)
    ? chapterGoal(source, beat) : prompt
  const generate = () => activity.run(async controller => {
    if (!draft || generating) return
    const version = previewVersion.current
    let received = false
    setGenerating(true); setGenerateError('')
    const bound = passage
    try {
      const source = await prepareDraft()
      if (!source || source.id !== draft.id || controller.signal.aborted) return
      const body = { projectId, chapterId: source.id, task, prompt: effectivePrompt(source), chapterContent: source.content,
        chapterOutline: source.detailed_outline || undefined, scope: 'upto', baseRevision: source.revision }
      // Classic generation publishes one validated artifact. A partial stream
      // must never consume a comparison slot or enable adoption.
      type Event = { type: 'delta'; text: string } | { type: 'error'; message?: string } | ({ type: 'done' } & GenerationResult)
      for await (const event of streamEvents<Event>('/api/ai/generate/stream', body, controller.signal)) {
        if (controller.signal.aborted || draftRef.current?.id !== draft.id) return
        if (event.type === 'delta') {
          if (received) setPartial(text => text + event.text)
          else setPartial(event.text)
          received = true
          continue
        }
        if (event.type !== 'done') continue
        if (event.contextReport && version === previewVersion.current && snapshotOf(source) === snapshotOf(draftRef.current)) {
          previewSnapshotRef.current = snapshotOf(source)
          setContextReport(event.contextReport)
        }
        const result = requireCandidate(event)
        setPartial('')
        setVariants(rows => [...rows, { ...result, chapterId: draft.id, task, selectionSnapshot: bound || undefined }])
        setActiveVariant(variants.length)
      }
    } catch (error) {
      if (!controller.signal.aborted) setGenerateError((error as Error).message)
    } finally { setGenerating(false) }
  })
  const previewContext = async () => {
    if (!draft) return
    const version = ++previewVersion.current
    setPreviewing(true); setGenerateError(''); setContextReport(null); setPrecheckIssues(null)
    try {
      const source = await prepareDraft()
      if (!source || source.id !== draft.id || version !== previewVersion.current) return
      const [context, precheck] = await Promise.all([
        // 与实际生成完全同一份编辑快照：未保存正文 + 当前细纲 + upto 视角
        post<{ report: ContextReport }>('/api/ai/context', { projectId, task, chapterId: source.id, baseRevision: source.revision, prompt: effectivePrompt(source), chapterContent: source.content, chapterOutline: source.detailed_outline || undefined, scope: 'upto' }),
        api<{ issues: PrecheckIssue[] }>(`/api/chapters/${draft.id}/precheck`),
      ])
      if (draftRef.current?.id !== draft.id || version !== previewVersion.current) return
      if (snapshotOf(source) !== snapshotOf(draftRef.current)) throw new Error('预览期间章节已修改，请重新预览。')
      previewSnapshotRef.current = snapshotOf(source); setContextReport(context.report); setPrecheckIssues(precheck.issues)
    } catch (error) { if (version === previewVersion.current) setGenerateError((error as Error).message) } finally { setPreviewing(false) }
  }
  const rewriteSummary = () => summaryActivity.run(async ({ signal }) => {
    if (!draft) return
    setSummarizing(true); setSummaryNotice('')
    try {
      const source = await prepareDraft()
      if (!source || source.id !== draft.id) return
      const next = await post<Chapter>(`/api/chapters/${draft.id}/summary/rewrite`, { baseRevision: source.revision }, signal)
      setChapters(rows => rows.map(row => row.id === next.id ? next : row))
      const current = draftRef.current
      if (!current || current.id !== next.id) return
      if (snapshotOf(current) === snapshotOf(source)) applyDraft(next)
      else {
        expectedUpdatedRef.current = next.updated_at
        savedSnapshotRef.current = snapshotOf(next)
        setDraft({ ...current, updated_at: next.updated_at, revision: next.revision,
          summary: current.summary === source.summary ? next.summary : current.summary })
      }
      setSummaryNotice('已根据保存时的正文重写摘要，章节记忆已同步。')
    } catch (error) {
      if (!signal.aborted && draftRef.current?.id === draft.id) setSummaryNotice((error as Error).message)
    } finally { setSummarizing(false) }
  })
  const workshopPrompts: Record<string, string> = {
    scan: '扫描当前章节前的故事状态，列出本章必须承接的事实、未解决承诺和角色知识边界。',
    motivation: '分析本章出场角色的外在目标、内在需求、隐瞒信息与可接受代价。',
    conflict: '让角色目标发生正面碰撞，设计逐级升级且由既有因果驱动的冲突。',
    scenes: '把本章拆成场景序列，每场写清目标、阻力、信息增量、转折与出场状态。',
    check: '检查细纲中的持有物、角色知识、时间地点、力量规则和正史事实冲突，并给出一次修订建议。',
  }
  const chooseStage = (stage: string) => { setWorkshopStage(stage); setPrompt(workshopPrompts[stage]) }
  const currentResult = variants[activeVariant] || null
  // The scene ID and branch indentation are part of the script, not Markdown.
  const adoptable = currentResult?.task === 'prose' && (isGame || formatType === 'screenplay')
    ? currentResult.output.trim() : cleanAdoptable(currentResult?.output || '')
  const sendFeedback = (generationId: string | undefined, action: 'appended' | 'discarded') => {
    if (generationId) void post(`/api/generations/${generationId}/feedback`, { action }).catch(reportError)
  }
  const [adoptionNotice, setAdoptionNotice] = useState<string | null>(null)
  // 预览依据与编辑内容的一致性：作者改字后预览即过期，清空旧报告防止误信
  const previewSnapshotRef = useRef('')
  useEffect(() => {
    if (contextReport && previewSnapshotRef.current && snapshotOf(draftRef.current || ({ content: '' } as Chapter)) !== previewSnapshotRef.current) {
      setContextReport(null); setPrecheckIssues(null)
      previewSnapshotRef.current = ''
    }
  }, [draft, contextReport])
  // 采纳后自动预检：对比采纳前后的规则检查差异，把"这次生成引入了什么问题"变成即时反馈
  // 采纳状态按 generationId 记录（唯一身份），不按版本索引——切章/丢弃候选不会误标
  const adoptedIdsRef = useRef<Set<string>>(new Set())
  // 撤销记录：插入文本 + 前后锚文本 + 章节与候选 ID。
  // 多处匹配同一段文字时（原稿已有相同段落），indexOf 会定位到错误位置——
  // 此时用锚文本确认插入点，仍不确定就交给作者手动处理。
  const undoAdoptRef = useRef<{ chapterId: string; inserted: string; start: number; preAnchor: string; generationId?: string } | null>(null)

  const undoAdoption = async () => {
    const record = undoAdoptRef.current
    if (!record || !draft || draft.id !== record.chapterId) { setAdoptionNotice('没有可撤销的采纳（或已切换章节）。'); return }
    const { start, inserted, preAnchor } = record
    if (draft.content.slice(Math.max(0, start - 30), start + inserted.length) !== preAnchor + inserted) {
      setAdoptionNotice('插入位置或正文已修改，请手动撤销。')
      return
    }
    draftRef.current = { ...draft, content: draft.content.slice(0, start) + draft.content.slice(start + inserted.length) }
    setDraft(draftRef.current)
    sendFeedback(record.generationId, 'discarded')
    undoAdoptRef.current = null
    // 撤销的是 record.generationId（记录时保存的），不是当前切换到的版本
    if (record.generationId) adoptedIdsRef.current.delete(record.generationId)
    setAdoptionNotice(await save() ? '已撤销本次插入并保存，保留了之后的修改。' : '已在编辑器里撤销，请重试保存。')
  }

  // ========== ⑤ 局部替换：重写对白/压缩描写的结果替换选区而非追加 ==========

  const captureSelection = (target: HTMLTextAreaElement) => {
    const raw = target.value.slice(target.selectionStart, target.selectionEnd)
    if (document.activeElement !== target) return
    setBarVisible(Boolean(raw.trim()))
    if (raw.trim() && draftRef.current) {
      // 保存原始文本与精确位置：替换校验用 raw，提示词展示才用 trim（含尾部换行的整段选择不再被拒）
      setPassage({ chapterId: draftRef.current.id, text: raw, start: target.selectionStart, end: target.selectionEnd })
    } else setPassage(undefined)
  }
  useEffect(() => {
    const field = editor.current
    if (!field) return
    const changed = () => captureSelection(field)
    field.addEventListener('selectionchange', changed)
    return () => field.removeEventListener('selectionchange', changed)
  }, [draft?.id, scriptPreview])
  const replaceSelection = async () => {
    if (currentResult?.executionStatus === 'pending') return
    // 优先用候选上绑定的生成时选区快照——生成后作者改选了 B 也不会把 A 的结果写进 B
    const record = currentResult?.selectionSnapshot
    if (!record || !draft || record.chapterId !== draft.id) { setAdoptionNotice('该候选没有绑定的选区（或选区来自其他章节）。请选中段落后重新生成。'); return }
    await replacePassage(record, adoptable)
  }
  const replacePassage = async (record: NonNullable<GenerationResult['selectionSnapshot']>, cleaned: string) => {
    if (!cleaned.trim() || !draft) return
    const current = draftRef.current?.content || draft.content
    // 精确校验：原始选区文本（含空白）必须仍在记录的位置上
    if (current.slice(record.start, record.end) !== record.text) {
      setAdoptionNotice('生成时的选区对应的原文已修改，无法自动替换。请手动用生成结果替换。')
      return
    }
    const latest = draftRef.current
    if (latest?.id !== record.chapterId) return
    draftRef.current = { ...latest, content: current.slice(0, record.start) + cleaned + current.slice(record.end) }
    setDraft(draftRef.current)
    setPassage(undefined)
    const persisted = await save()
    if (persisted) guide?.dismiss()
    setAdoptionNotice(persisted ? '已替换选中段落并保存，可在历史版本中恢复。' : '已在编辑器里替换，请重试保存。')
  }

  const appendResult = async () => {
    if (currentResult?.executionStatus === 'pending') return
    if (!draft || !currentResult?.output.trim()) return
    if (currentResult.chapterId && currentResult.chapterId !== draft.id) { setAdoptionNotice('该结果属于其他章节，已阻止追加——请切换回原章节采纳。'); return }
    if (currentResult.task === 'chapter_outline') { setAdoptionNotice('这是细纲结果，请点「一键写入细纲」。'); return }
    if (currentResult.generationId && adoptedIdsRef.current.has(currentResult.generationId)) { setAdoptionNotice('该版本已追加过；如需再次插入请先生成新版本。'); return }
    // 预检完成后基于 draftRef.current（最新正文）插入，而不是点击时捕获的 draft.content
    const before = await api<{ issues: Array<{ title: string }> }>(`/api/chapters/${draft.id}/precheck`)
    const latest = await prepareDraft()
    if (!latest || latest.id !== draft.id) { setAdoptionNotice('章节已切换，采纳中止。'); return }
    const inserted = adoptable
    const merged = `${latest.content}${latest.content ? '\n\n' : ''}${inserted}`
    const preAnchor = latest.content.slice(-30)
    // 直接构造新 draft 并同步 draftRef（不等 useEffect），再调 save
    const newDraft = { ...latest, content: merged }
    draftRef.current = newDraft
    setDraft(newDraft)
    const savedOk = await save()
    if (!savedOk) {
      setAdoptionNotice('追加内容已放入编辑器，但保存失败。请点工具栏「保存」重试后再离开本页。')
      return
    }
    if (currentResult.generationId) adoptedIdsRef.current.add(currentResult.generationId)
    guide?.dismiss()
    undoAdoptRef.current = { chapterId: draft.id, inserted: merged.slice(latest.content.length), start: latest.content.length, preAnchor, generationId: currentResult.generationId }
    sendFeedback(currentResult.generationId, 'appended')
    const after = await api<{ issues: Array<{ title: string }> }>(`/api/chapters/${draft.id}/precheck`).catch(error => {
      setAdoptionNotice(`已追加并保存，预检失败：${(error as Error).message}`)
      return null
    })
    if (!after || draftRef.current?.id !== draft.id) return
    const beforeTitles = new Set(before.issues.map((issue) => issue.title))
    const added = after.issues.filter((issue) => !beforeTitles.has(issue.title))
    setAdoptionNotice(added.length
      ? `已追加到正文并保存；预检新增 ${added.length} 个提示：${added.slice(0, 3).map((issue) => issue.title).join('；')}${added.length > 3 ? ' 等' : ''}。`
      : '已追加到正文并保存；预检无新增提示。可点「撤销采纳」只移除插入的内容。')
  }
  const discardVariants = () => {
    variants.forEach(item => { if (!adoptedIdsRef.current.has(item.generationId || '')) sendFeedback(item.generationId, 'discarded') })
    setVariants([]); setActiveVariant(0)
  }
  const toggleFull = (item: ChapterHistory) => {
    setExpandedHistory((current) => current === item.id ? '' : item.id)
    setCompareWith('')
  }
  const startCompare = (item: ChapterHistory) => {
    if (compareWith === item.id) { setCompareWith(''); return }
    setCompareBase(draft?.content || '')
    setExpandedHistory('')
    setCompareWith(item.id)
  }

  const openHistory = async () => {
    if (!draft) return
    setHistoryRows([]); setHistoryOpen(true); setHistoryLoading(true)
    try { setHistoryRows(await api<ChapterHistory[]>(`/api/chapters/${draft.id}/history`)) } finally { setHistoryLoading(false) }
  }
  const restoreHistory = async (historyId: string) => {
    if (!draft) return
    await prepareDraft()
    const next = await post<Chapter>(`/api/chapters/${draft.id}/history/${historyId}/restore`, {})
    setChapters((rows) => rows.map((row) => row.id === next.id ? next : row))
    applyDraft(next)
    setHistoryOpen(false)
  }

  const refreshAfterCommit = async (advance = false) => {
    guide?.dismiss()
    const rows = await api<Chapter[]>(`/api/projects/${projectId}/chapters`)
    void reloadProjects().catch(reportError)
    const current = draftRef.current
    const latest = rows.find(row => row.id === draft?.id)
    if (!current || !latest || current.id !== latest.id) return
    if (snapshotOf(current) === savedSnapshotRef.current) {
      setChapters(rows)
      const next = advance && rows[rows.indexOf(latest) + 1]
      if (next) {
        if (activeBeatId || queryChapterId) setSearchParams({}, { replace: true })
        setSelectedId(next.id)
        applyDraft(next)
        assistantPanel.current?.scrollTo({ top: 0 })
      } else applyDraft(latest)
    } else setAdoptionNotice('改稿已保存，编辑器保留了新的本地修改。请对照历史版本处理。')
  }

  const nextNumber = (chapters.at(-1)?.position ?? -1) + 2
  const newChapter = {
    label: `写入为新${unit}（${chapterNumber(formatType, nextNumber)}）`,
    write: async (source: Chapter, prose: string, readerState?: unknown) => {
      if (source.id !== draftRef.current?.id || source.project_id !== projectId) throw new Error('目标章节已切换。')
      const row = await post<Chapter>(`/api/projects/${projectId}/chapters`, {
        adopt: { sourceId: source.id, baseRevision: source.revision, number: nextNumber, formatType,
          beatId: activeBeatId || undefined, prose, readerState },
      })
      guide?.dismiss()
      setChapters(rows => [...rows, row])
      void reloadProjects().catch(reportError)
      if (activeBeatId) setBeats(rows => rows.map(b => b.id === activeBeatId ? { ...b, chapter_id: row.id } : b))
      if (draftRef.current?.id === source.id && snapshotOf(draftRef.current) === savedSnapshotRef.current) {
        setSelectedId(row.id)
        applyDraft(row)
        setSearchParams({}, { replace: true })
        void api<Volume[]>(`/api/projects/${projectId}/volumes`).then(setVolumes).catch(reportError)
      } else setAdoptionNotice(`已写入「${row.title}」，当前编辑内容已保留。`)
      return row
    },
  }
  if (loadError) return <EmptyState icon={<BookOpen />} title="无法载入写作目标" text={loadError}
    action={<Button onClick={() => navigate('/storyline')}>返回故事线</Button>} />
  if (activeBeatId && beat?.id !== activeBeatId) return <LoadingState label="正在读取节拍…" />
  if (activeBeatId && beat && !beat.chapter_id) return <EmptyState icon={<BookOpen />}
    title={`「${beat.title}」尚未绑定${unit}`} text="创建专属写作位置，并从节拍的目标、冲突和转折生成细纲。"
    action={<Button onClick={async () => {
      await post(`/api/projects/${projectId}/beats/${beat.id}/chapter`, {})
      await load()
    }}>创建并绑定专属{unit}</Button>} />
  if (initializing) return <LoadingState label="正在准备世界观和开篇节拍…" />
  if (!chapters.length) return <EmptyState icon={<BookOpen />} title={`还没有${unit}`} text="创建后即可开始写作。" action={<Button onClick={addChapter}>创建首个{unit}</Button>} />
  const showRail = !lite && railOpen && !focusMode
  const targetRevision: RevisionTarget = (goal, range) => {
    if (!draft || (range && draft.content.slice(range.start, range.end) !== range.text)) return
    flushSync(() => {
      setPanelOpen(true)
      setCopilotTab('revise')
      setPassage(range && { ...range, chapterId: draft.id })
      setBarVisible(false)
    })
    assistantPanel.current?.scrollTo({ top: 0 })
    assistantPanel.current?.scrollIntoView({ block: 'nearest' })
    revision.current?.target(goal, range ? 'generate' : 'prefill')
  }
  return <div className={`writing-layout ${focusMode ? 'is-zen' : ''} ${panelOpen ? 'ai-open' : 'ai-closed'} ${panelPinned ? 'ai-pinned' : 'ai-floating'} ${showRail ? '' : 'rail-closed'}`}>
    <div className="studio-bar">
      {guide && <GuideRibbon step={step} dismiss={guide.dismiss} />}
      {!lite && <>
        <IconButton label={showRail ? '收起章节目录' : '展开章节目录'} aria-expanded={showRail} onClick={() => {
          setRailOpen(!showRail)
          localStorage.setItem('novelweaver.rail', showRail ? '0' : '1')
          setFocusMode(false)
        }}>{showRail ? <PanelLeftClose size={17} /> : <PanelLeftOpen size={17} />}</IconButton>
        <div className="layout-modes" role="group" aria-label="写作布局">
          {([['正文优先', 38], ['均衡双栏', 50], ['副驾宽屏', 60]] as const).map(([label, ratio]) =>
            <button key={label} aria-label={label} title={`${label} · ${100 - ratio}/${ratio}`}
              aria-pressed={panelOpen && panelPinned && split === ratio}
              onClick={() => setLayout(ratio)}>{label}</button>)}
        </div>
      </>}
      {draft && !showRail && !guide && <div className="chapter-nav-mobile"><IconButton label="新建章节" onClick={addChapter}><FilePlus2 size={16} /></IconButton><IconButton label="上一章" disabled={!prevChapter} onClick={() => prevChapter && void selectChapter(prevChapter.id)}><ChevronLeft size={16} /></IconButton><select value={draft.id} onChange={(event) => void selectChapter(event.target.value)} aria-label="跳转章节">{chapters.map((chapter) => <option key={chapter.id} value={chapter.id}>{String(chapter.position + 1).padStart(2, '0')} {chapter.title}</option>)}</select><IconButton label="下一章" disabled={!nextChapter} onClick={() => nextChapter && void selectChapter(nextChapter.id)}><ChevronRight size={16} /></IconButton></div>}
      {!panelOpen && <IconButton label="打开创作副驾" onClick={() => { setFocusMode(false); setPanelOpen(true) }}><Sparkles size={18} /></IconButton>}
    </div>
    <div className="studio-body">
    <aside className="chapter-rail">
      <header><div><strong>{isGame ? '主线与任务节点' : isScriptFormat ? '幕与场次' : '卷与章节'}</strong><span>{bookmarkedOnly ? `${visibleChapters.length}/${chapters.length}` : chapters.length}</span></div><IconButton label="新建卷" onClick={() => setVolumeOpen(true)}><FolderPlus size={16} /></IconButton><IconButton label={bookmarkedOnly ? '显示全部章节' : '仅看书签'} className={bookmarkedOnly ? 'active' : ''} onClick={() => setBookmarkedOnly((value) => !value)}><Filter size={16} /></IconButton><IconButton label={draft ? '在当前章后新建' : '新建章节'} onClick={addChapter}><FilePlus2 size={17} /></IconButton></header>
      <div className="chapter-rail-list volume-tree">{volumeGroups.map(({ volume, chapters: volumeChapters }) => <section key={volume.id} className="volume-group"><div className="volume-row"><button onClick={() => setCollapsedVolumes((current) => { const next = new Set(current); next.has(volume.id) ? next.delete(volume.id) : next.add(volume.id); return next })}>{collapsedVolumes.has(volume.id) ? <ChevronRight size={14} /> : <ChevronDown size={14} />}<div><strong>{volume.title}</strong><small>{volumeChapters.length} {isGame ? '个任务' : isScriptFormat ? '场' : '章'} · {Number(volume.character_count || 0).toLocaleString()} 字</small></div></button><IconButton label={`编辑${volume.title}`} onClick={() => setEditingVolume({ ...volume })}><Pencil size={13} /></IconButton></div>{!collapsedVolumes.has(volume.id) && volumeChapters.map((chapter) => <button key={chapter.id} className={`${chapter.id === selectedId ? 'active' : ''} importance-${chapter.importance}`} onClick={() => void selectChapter(chapter.id)}><span>{String(chapter.position + 1).padStart(2, '0')}</span><div><strong>{chapter.bookmarked ? <BookmarkCheck size={11} /> : null}{chapter.title}{chapter.status === 'needs_review' && ' · 待审'}</strong>{arcBadge(chapter.id)}<small>{chapter.content.replace(/\s/g, '').length.toLocaleString()} 字 · {chapter.pov || '未定视角'}{chapter.importance !== 'normal' ? ` · ${chapter.importance === 'critical' ? '关键' : '重要'}` : ''}</small></div><ChevronRight size={15} /></button>)}</section>)}</div>
    </aside>
    <div className="writing-panes" ref={panes}>
    <section className="editor-pane">
      {draft && <>
        <header className="editor-toolbar"><div className="editor-actions">
          <SlopRadar key={draft.id} content={draft.content} revise={targetRevision} />
          {!lite && <>
            <Button variant="secondary" onClick={() => {
              setFocusMode(false)
              setPanelOpen(true)
              setCopilotTab('super')
              superAgent.current?.generate()
              requestAnimationFrame(() => {
                assistantPanel.current?.scrollTo({ top: 0 })
                assistantPanel.current?.scrollIntoView({ block: 'nearest' })
              })
            }}>一键写本章</Button>
            {draft.status !== 'needs_review' && <Badge tone={draft.status === 'revised' ? 'teal' : 'neutral'}>{draft.status === 'revised' ? '已修订' : '草稿'}</Badge>}
            {draft.content_hash && draft.content_hash !== draft.analyzed_hash && <button className="stale-chip" onClick={() => navigate(analysisPath)} title="本章正文已修改，人物/事件/事实仍基于旧稿；到分析与审查重新分析后解除">分析基于旧稿</button>}
            <span className="save-state">{saved && <><Check size={14} /> 已保存</>}</span>
          </>}
          <IconButton label="阅读设置（字号/行距/宽度）" onClick={() => setReaderOpen(true)}><Type size={17} /></IconButton>
          <IconButton label="历史版本" onClick={openHistory}><History size={17} /></IconButton>
          {!lite && <>
            <IconButton label={draft.bookmarked ? '取消书签' : '添加书签'} className={draft.bookmarked ? 'active' : ''} onClick={() => updateMark({ bookmarked: !draft.bookmarked })}>{draft.bookmarked ? <BookmarkCheck size={17} /> : <Bookmark size={17} />}</IconButton>
            <IconButton label={draft.excluded ? '本章已设为保留但不导出' : '保留本章但不导出（备用稿）'} className={draft.excluded ? 'active' : ''} onClick={() => updateMark({ excluded: !draft.excluded })}><EyeOff size={17} /></IconButton>
          </>}
          <Button variant="secondary" {...tooltip('保存')} onClick={save} disabled={saving}>{saving ? <Loader2 className="spin" size={15} /> : <Save size={15} />} 保存</Button>
          {!lite && <IconButton label="删除当前章节" className="danger-icon" onClick={() => setDeleteOpen(true)}><Trash2 size={17} /></IconButton>}
        </div>
          <IconButton className="zen-enter" label="禅模式" onClick={() => zen(true)}><Maximize2 size={17} /></IconButton>
        </header>
        {focusMode && <button className="zen-exit" onClick={() => zen(false)}>退出禅模式 <kbd>Esc</kbd></button>}
        {!focusMode && <div className="editor-meta">{localDraftNotice && <div className="local-draft-notice"><span>检测到 {localDraftNotice.savedAt ? new Date(localDraftNotice.savedAt).toLocaleString('zh-CN') : ''} 的本地草稿与服务器正文不同（可能来自一次未完成的保存）。</span><Button variant="secondary" onClick={localDraftNotice.restore}>恢复本地草稿</Button><Button variant="ghost" onClick={() => { if (draft) { clearMirror(draft.id); } setLocalDraftNotice(null) }}>丢弃</Button></div>}
          {draft.status === 'needs_review' && <div className="local-draft-notice" role="status">
            <span>待审草稿 · 请核对读者预期、线索与保密边界。</span>
            <Button variant="secondary" disabled={saving} onClick={() => setDraft({ ...draft,status: 'revised' })}>标记已审</Button>
          </div>}
          <div className="chapter-heading">
            <Input className="chapter-title-input" aria-label="章节标题" value={draft.title} onChange={(event) => { setDraft({ ...draft, title: event.target.value }) }} />
            <span className="chapter-stats">{arcBadge(draft.id)}
              <span>{volumes.find(v => v.id === draft.volume_id)?.title || '未分卷'} · 视角 {draft.pov || '未指定'}</span>
              {wordCount.toLocaleString()} / {draft.target_words.toLocaleString()} 字
            </span>
            <button aria-expanded={metaOpen} aria-controls="chapter-properties" onClick={() => setMetaOpen(!metaOpen)}>
              属性与摘要 {metaOpen ? '▴' : '▾'}
            </button>
          </div>
          <div id="chapter-properties" className="chapter-drawer" inert={lite || !metaOpen}><div>
          <div className="chapter-facts"><label><span>所属卷</span><select className="input" value={draft.volume_id || ''} onChange={(event) => moveChapter(event.target.value)}>{volumes.map((volume) => <option key={volume.id} value={volume.id}>{volume.title}</option>)}</select></label><label><span>视角</span><Input value={draft.pov} onChange={(event) => setDraft({ ...draft, pov: event.target.value })} placeholder="未指定" /></label><label><span>目标</span><div><Target size={14} /><Input type="number" value={draft.target_words} onChange={(event) => setDraft({ ...draft, target_words: Number(event.target.value) })} /></div></label><label><span>重要性</span><select className="input importance-select" value={draft.importance} onChange={(event) => updateMark({ importance: event.target.value as Chapter['importance'] })}><option value="normal">普通</option><option value="important">重要</option><option value="critical">关键</option></select></label></div><div className="summary-row"><Textarea className="summary-input" value={draft.summary} onChange={(event) => setDraft({ ...draft, summary: event.target.value })} placeholder="用一两句话记录本章的信息增量和状态变化……" rows={2} /><Button variant="secondary" className="summary-ai" onClick={rewriteSummary} disabled={summarizing || saving || wordCount < 40} title={wordCount < 40 ? '正文至少需要 40 字' : '用模型重写本章摘要'}>{summarizing ? <Loader2 className="spin" size={14} /> : <Sparkles size={14} />} AI 摘要</Button>{summarizing && <Button variant="ghost" onClick={summaryActivity.pause}>暂停并重新编辑</Button>}</div>{summaryNotice && <p className="summary-notice">{summaryNotice}</p>}
          </div></div>
        </div>}
        {!focusMode && !lite && <section className={`chapter-outline ${outlineExpanded ? 'expanded' : ''}`}><header><button aria-expanded={outlineExpanded} onClick={() => setOutlineExpanded((value) => !value)}>{outlineExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}<ListTree size={15} /><strong>本章细纲</strong>{draft.detailed_outline ? (draft.outline_source ? <Badge tone="teal">由全书大纲拆分</Badge> : <Badge>已有细纲</Badge>) : <Badge tone="amber">还没有细纲</Badge>}</button>{outlineExpanded && <Button variant="ghost" onClick={() => setOutlineEditing((value) => !value)}><Pencil size={13} /> {outlineEditing ? '预览' : '编辑'}</Button>}{!draft.detailed_outline && !outlineEditing && <Button variant="ghost" onClick={() => { setOutlineExpanded(true); setOutlineEditing(true) }}><Pencil size={13} /> 手写细纲</Button>}</header>{outlineExpanded && <div>
          {draft.volume_title && <p className="outline-context">{draft.volume_title} · {volumes.find(v => v.id === draft.volume_id)?.summary || '暂无卷摘要'}</p>}
          {beat && <p className="outline-context">节拍 · {beat.title}　{[beat.goal, beat.conflict, beat.turn].filter(Boolean).join(' · ')}</p>}
          {outlineEditing ? <><Textarea rows={16} value={draft.detailed_outline} onChange={(event) => setDraft({ ...draft, detailed_outline: event.target.value })} placeholder="先手写构思，或用右侧创作 Agent 生成——写好后点保存细纲。" /><Button onClick={saveDetailedOutline}><Save size={14} /> 保存细纲</Button></> : draft.detailed_outline ? <MarkdownLike text={draft.detailed_outline} /> : <p className="outline-empty-hint">还没有细纲。<Button variant="ghost" onClick={() => { setOutlineExpanded(true); setOutlineEditing(true) }}><Pencil size={13} /> 手写</Button>或用右侧创作 Agent 生成。</p>}</div>}</section>}
        {hasScriptPreview && scriptPreview ? <div className="script-manuscript" style={{ fontSize: reader.fontSize, maxWidth: reader.width }}><ScriptPreview game={isGame} text={draft.content} /></div> :
        <div className="manuscript-wrap">
        <Textarea ref={editor} aria-label="正文" className={`manuscript-editor ${focusMode ? 'focus-mode' : ''} ${isScriptFormat || isGame ? 'script-mode' : ''}`} style={{ fontSize: reader.fontSize, lineHeight: reader.lineHeight, maxWidth: reader.width }} value={draft.content} onSelect={event => { if (!('onselectionchange' in event.currentTarget)) captureSelection(event.currentTarget) }}
          onBlur={event => { if (!event.relatedTarget?.closest('.selection-bar')) setBarVisible(false) }}
          onKeyDown={event => {
            if (event.key === 'Escape' && barVisible && !event.nativeEvent.isComposing) {
              event.stopPropagation()
              setBarVisible(false)
            }
          }}
          onChange={event => {
            setBarVisible(false); setPassage(undefined)
            setDraft({ ...draft, content: event.target.value })
          }} placeholder={isGame ? '# 场景ID：SCN_01\n# 场景名称：…\n# 前置条件：无\n# 场上角色：…\n\n[演出：背景 -> 地点]\n角色（表情）：对白…' : isScriptFormat ? '场1. 内 地点 夜\n\n动作描写（仅写镜头可见、声音可闻）...\n\n角色名\n（表演提示）\n台词...' : '从一个正在发生的动作开始……'} spellCheck={false} />
        <SelectionActions key={draft.id} projectId={projectId} editor={editor} prepare={prepareDraft}
          passage={barVisible && passage?.chapterId === draft.id ? passage : null}
          hide={() => setBarVisible(false)}
          replace={(record, text) => void replacePassage(record, text)}
          revise={() => {
            flushSync(() => { setFocusMode(false); setPanelOpen(true); setCopilotTab('revise') })
            assistantPanel.current?.scrollTo({ top: 0 })
            revision.current?.startSelection()
          }} />
        </div>}
        {adoptionNotice && (!focusMode || autosave === 'error') && <p role="status" className="adoption-notice">{adoptionNotice}</p>}
        <footer className={hasScriptPreview ? "editor-footer script-footer" : "editor-footer"}>{!focusMode && hasScriptPreview && <Button variant="ghost" onClick={() => setScriptPreview(v => !v)}>{scriptPreview ? '编辑' + scriptLabel : scriptLabel + '预览'}</Button>}<span>{focusMode ? `${wordCount.toLocaleString()} / ${draft.target_words.toLocaleString()} 字` : `目标完成度 ${Math.min(Math.round(wordCount / draft.target_words * 100), 100)}%`}</span><div className="mini-progress"><i style={{ width: `${Math.min(wordCount / draft.target_words * 100, 100)}%` }} /></div><span>{autosave === 'saving' || saving ? '自动保存中…' : autosave === 'pending' ? '有未保存更改' : autosave === 'error' ? '自动保存失败' : autosave === 'copied' ? '正文已复制到剪贴板' : '已自动保存'}</span>{autosave === 'error' && <><Button variant="secondary" onClick={() => void save()}><RotateCcw size={13} /> 立即重试保存</Button><Button variant="ghost" onClick={async () => { await copyText(draft.content); setAutosave('copied') }} title="把本章全文复制到剪贴板，防止丢失"><Copy size={13} /> 复制正文</Button></>}</footer>
      </>}
    </section>
    {panelOpen && panelPinned && <div className="studio-splitter" role="separator" tabIndex={0}
      aria-orientation="vertical" aria-valuemin={32} aria-valuemax={70} aria-valuenow={split}
      {...tooltip('拖动或按左右键调整副驾宽度，双击恢复均衡')}
      onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)}
      onPointerMove={event => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId) || !panes.current) return
        const rect = panes.current.getBoundingClientRect()
        resize(100 * (rect.right - event.clientX - event.currentTarget.offsetWidth / 2) / rect.width)
      }}
      onDoubleClick={() => setSplit(50)}
      onKeyDown={e => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault()
          const rect = panes.current?.getBoundingClientRect()
          if (rect) {
            const current = (rect.right - e.currentTarget.getBoundingClientRect().right) / rect.width
            resize(current * 100 + (e.key === 'ArrowLeft' ? 2 : -2))
          }
        }
      }}><GripVertical size={14} /></div>}
    <aside ref={assistantPanel} hidden={!panelOpen} className="ai-panel" style={{ flexBasis: split + '%' }}><header><div><WandSparkles size={18} /><div><strong>Super Agent 副驾</strong><span>{panelPinned ? '已固定在写作区' : '悬浮面板'}</span></div></div><span className="agent-panel-actions">{!lite && <IconButton label={panelPinned ? '取消固定助手' : '固定助手'} onClick={() => setPanelPinned((value) => !value)}>{panelPinned ? <Pin size={17} /> : <PinOff size={17} />}</IconButton>}<IconButton label="收起助手" onClick={() => setPanelOpen(false)}><PanelRightClose size={18} /></IconButton></span></header>
      <div className="copilot-tabs" role="group" aria-label="写作助手">
        <button aria-pressed={copilotTab === 'super'} className={copilotTab === 'super' ? 'active' : ''} onClick={() => setCopilotTab('super')}>双视角创作</button>
        <button aria-pressed={copilotTab === 'revise'} className={copilotTab === 'revise' ? 'active' : ''} onClick={() => setCopilotTab('revise')}>局部改稿</button>
        <button aria-pressed={copilotTab === 'classic'} className={copilotTab === 'classic' ? 'active' : ''} onClick={() => setCopilotTab('classic')}>任务/经典</button>
      </div>
      <div style={{ display: copilotTab === 'super' ? 'contents' : 'none' }}>
        <SuperAgentCopilot key={JSON.stringify([draft?.id, beat?.id, formatType])} ref={superAgent}
          finale={!!draft && roles.get(draft.id) === 'finale'}
          projectId={projectId} chapter={draft} formatType={formatType} beat={beat} newChapter={newChapter}
          prepare={prepareDraft} onCommitted={refreshAfterCommit} hasNext={Boolean(nextChapter)}
          initialSecret={guide?.secret} onRead={() => setStep(current => Math.max(current, 2))} revise={targetRevision}
          autoWrite={autoWrite} setAutoWrite={setAutoWrite} />
      </div>
      <CopilotPanel visible={copilotTab === 'revise'}>{draft && <HarnessPanel ref={revision} key={draft.id} projectId={projectId} chapter={draft} selection={passage?.chapterId === draft.id ? passage : null} prepare={prepareDraft} onProposed={() => setStep(3)} onChanged={refreshAfterCommit} />}</CopilotPanel>
      <CopilotPanel visible={copilotTab === 'classic'}><TaskPanel beat={beat} newChapter={newChapter} key={draft?.id} prepare={prepareDraft} onSaved={refreshAfterCommit} onRevise={() => setCopilotTab('revise')} projectId={projectId} chapter={draft} /></CopilotPanel>
      {copilotTab === 'classic' && <>
      <div className="agent-context"><span>上下文</span><Badge tone="teal">当前章节</Badge><Badge>人物状态</Badge><Badge>活跃剧情线</Badge><Badge>相关原文</Badge></div>
      <div className="agent-tabs"><button className={task === 'chapter_outline' ? 'active' : ''} onClick={() => setTask('chapter_outline')}>章节细纲</button><button className={task === 'prose' ? 'active' : ''} onClick={() => setTask('prose')}>正文草稿</button></div>
      {task === 'chapter_outline' && <div className="workshop-steps">{[['scan', '扫描'], ['motivation', '动机'], ['conflict', '冲突'], ['scenes', '场景'], ['check', '检查']].map(([value, label], index) => <button key={value} className={workshopStage === value ? 'active' : ''} onClick={() => chooseStage(value)}><span>{index + 1}</span>{label}</button>)}</div>}
      <div className="quick-actions">{quickActions.map((action) => <button key={action.key} className="quick-action" onClick={() => runQuickAction(action)} title={action.scope}>{action.label}</button>)}</div>
        {actionScope && <p className="action-scope">本次范围：{actionScope}。可直接生成，或修改下方要求。</p>}
        <div className="agent-compose">
          {generating && <Button variant="secondary" onClick={activity.pause}>暂停并重新编辑</Button>}
          {partial && <><Textarea aria-label="未核验的生成片段" rows={6} disabled={generating} value={partial} onChange={e => setPartial(e.target.value)} />
            {!generating && <Button variant="ghost" onClick={() => { setPrompt(value => value + '\n参考片段：\n' + partial); setPartial('') }}>加入要求重新生成</Button>}</>}
          <Textarea value={draft && prompt === defaultPrompt ? effectivePrompt(draft) : prompt} onChange={(event) => setPrompt(event.target.value)} rows={5} /><div className="generation-gate"><Button variant="secondary" onClick={previewContext} disabled={previewing || generating || (task !== 'prose' && !prompt.trim())}>{previewing ? <Loader2 className="spin" size={16} /> : <Eye size={16} />} {previewing ? '计算中…' : '预览生成依据'}</Button><Button onClick={generate} disabled={generating || variants.length >= 3 || (task !== 'prose' && !prompt.trim())}>{generating ? <Loader2 className="spin" size={16} /> : <Sparkles size={16} />} {generating ? '正在生成…' : variants.length >= 3 ? '已满 3 版，请先清空' : variants.length ? `再生成一版（${variantLabel(variants.length)}）` : '一键生成'}</Button></div>{generateError && <p className="generate-error">{generateError}</p>}</div>
      {precheckIssues && precheckIssues.length > 0 && <div className="precheck-box"><header><ShieldAlert size={14} /><strong>生成前提示（{precheckIssues.length}）</strong></header><ul>{precheckIssues.slice(0, 3).map((issue, index) => <li key={index}><strong>{issue.title}</strong><span>{issue.description}</span></li>)}</ul>{precheckIssues.length > 3 && <small>其余 {precheckIssues.length - 3} 条可在分析与审查查看。提示不阻止生成。</small>}</div>}
      {contextReport && <div className="context-preview"><header><strong>本次生成依据</strong><span>{contextReport.estimatedTokens.toLocaleString()} / {contextReport.tokenBudget.toLocaleString()} tokens</span></header><p>已纳入 {contextReport.included.length} 项；因预算裁剪 {contextReport.trimmed.length} 项。</p><div>{contextReport.included.slice(0, 8).map((item) => <span key={`${item.kind}-${item.label}`}>{item.label}</span>)}</div></div>}
      <div className="agent-result">{generating && !currentResult?.output ? <LoadingState label="正在整理写作建议" /> : currentResult ? <>
        {variants.length > 0 && <div className="variant-tabs">{variants.map((item, index) => <button key={index} className={index === activeVariant ? 'active' : ''} onClick={() => setActiveVariant(index)}>{variantLabel(index)}</button>)}<Button variant="ghost" className="variant-clear" onClick={discardVariants} disabled={generating}>丢弃全部</Button></div>}
        {currentResult.verification?.hints?.map((hint, i) => <p key={i} className="correction-note">{hint}</p>)}
        <div className="result-meta"><span>{currentResult.model || (generating ? '正在生成…' : '')}</span><span>{currentResult.citations.length} 条记忆证据</span></div>
        <div style={{ fontSize: reader.fontSize - 1, lineHeight: reader.lineHeight }}>{hasScriptPreview && currentResult.task === 'prose' ? <ScriptPreview game={isGame} text={currentResult.output} /> : <MarkdownLike text={currentResult.output || (generating ? '…' : '')} citations={currentResult.citations} />}</div>
        {currentResult.task === 'chapter_outline'
          ? <WriteCandidate key={currentResult.generationId || activeVariant} projectId={projectId} chapter={draft}
              text={adoptable} destination="细纲" prepare={prepareDraft}
              disabled={generating || currentResult.chapterId !== draft?.id || currentResult.executionStatus !== 'candidate'}
              onSaved={async () => { await refreshAfterCommit(); setFocusMode(false); setOutlineExpanded(true); setOutlineEditing(false) }} />
          : <div className="button-row"><Button onClick={appendResult} disabled={generating || currentResult.chapterId !== draft?.id || currentResult.executionStatus !== 'candidate' || !currentResult.output.trim() || currentResult.chapterId !== draft?.id || Boolean(currentResult?.generationId && adoptedIdsRef.current.has(currentResult.generationId))} title={currentResult.chapterId !== draft?.id ? '该结果属于其他章节，切换回去再采纳' : Boolean(currentResult?.generationId && adoptedIdsRef.current.has(currentResult.generationId)) ? '该版本已追加' : ''}>{currentResult?.generationId && adoptedIdsRef.current.has(currentResult.generationId) ? '已追加' : `写入「${draft?.title}」`}</Button>
            <Button variant="secondary" disabled={generating || !draft || currentResult.chapterId !== draft?.id || currentResult.executionStatus !== 'candidate' || !adoptable || adoptedIdsRef.current.has(currentResult.generationId || '')}
              onClick={async () => {
                const source = await prepareDraft()
                if (!source || source.id !== currentResult.chapterId) throw new Error('目标章节已变化。')
                await newChapter.write(source, adoptable)
                sendFeedback(currentResult.generationId, 'appended')
              }}>{newChapter.label}</Button><CopyCandidate text={currentResult.output} />{currentResult.selectionSnapshot && <Button variant="secondary" onClick={replaceSelection} disabled={generating || currentResult.chapterId !== draft?.id || currentResult.executionStatus !== 'candidate' || !currentResult.output.trim()} title="把生成结果替换到正文中选中的段落位置">替换选中段落</Button>}{undoAdoptRef.current && <Button variant="ghost" onClick={undoAdoption}>撤销采纳</Button>}</div>}

      </> : <div className="agent-placeholder"><Sparkles size={22} /><p>生成结果会出现在这里。可生成多个版本并排对比，再挑选追加。所有新增事实仍需在审查台确认。</p></div>}</div></>}
    </aside>
    </div>
    </div>
    {readerOpen && <Modal title="阅读与排版设置" onClose={() => setReaderOpen(false)} footer={<Button variant="ghost" onClick={() => setReaderOpen(false)}>完成</Button>}>
      <div className="form-grid">
        <Field label={`正文字号：${reader.fontSize}px`}><input type="range" min={13} max={24} value={reader.fontSize} onChange={(event) => setReader({ ...reader, fontSize: Number(event.target.value) })} /></Field>
        <Field label={`行距：${reader.lineHeight.toFixed(1)}`}><input type="range" min={1.5} max={2.8} step={0.1} value={reader.lineHeight} onChange={(event) => setReader({ ...reader, lineHeight: Number(event.target.value) })} /></Field>
        <Field label={`阅读宽度：${reader.width}px`}><input type="range" min={600} max={1200} step={20} value={reader.width} onChange={(event) => setReader({ ...reader, width: Number(event.target.value) })} /></Field>
        <p className="correction-note">设置即时生效并记住。生成结果的排版与编辑器对齐，方便比较候选。</p>
      </div>
    </Modal>}
    {deleteOpen && draft && <Modal title="删除章节" onClose={() => setDeleteOpen(false)} footer={<><Button variant="ghost" onClick={() => setDeleteOpen(false)}>取消</Button><Button variant="danger" onClick={deleteChapter}><Trash2 size={15} /> 确认删除</Button></>}><div className="delete-confirm"><Trash2 size={24} /><p>将永久删除“<strong>{draft.title}</strong>”及其章节记忆和关联事件。其余章节会自动重新排序。</p></div></Modal>}
    {historyOpen && draft && <Modal title="历史版本" onClose={() => setHistoryOpen(false)} footer={<Button variant="ghost" onClick={() => setHistoryOpen(false)}>关闭</Button>}><div className="history-list">{historyLoading ? <p className="history-empty"><Loader2 className="spin" size={15} /> 正在读取历史版本…</p> : historyRows.length === 0 ? <p className="history-empty">还没有历史版本。正文发生实际变更并保存后会自动留档，每章最多保留 50 个版本；恢复前会先把当前内容存为新版本。</p> : historyRows.map((item) => <article key={item.id}>
            <div><strong>{item.title}</strong><small>{new Date(item.created_at).toLocaleString()} · {item.word_count.toLocaleString()} 字{item.detailed_outline ? ' · 含细纲快照' : ''}</small>
              {item.repair_summary && <p>提纲修复前 · {item.repair_summary} 恢复时同步还原节拍约束。</p>}
              {compareWith === item.id
                ? <DiffView left={compareBase} right={item.fullContent || item.preview} />
                : <p>{expandedHistory === item.id ? (item.fullContent || item.preview) : item.preview}{item.preview.length >= 120 && expandedHistory !== item.id ? '…' : ''}</p>}
            </div>
            <div className="history-actions"><Button variant="ghost" onClick={() => toggleFull(item)}>{expandedHistory === item.id ? '收起全文' : '全文'}</Button><Button variant="ghost" onClick={() => startCompare(item)}>{compareWith === item.id ? '退出对比' : '对比当前'}</Button><Button variant="secondary" onClick={() => restoreHistory(item.id)}><RotateCcw size={14} /> 恢复{item.detailed_outline ? '（正文+细纲）' : ''}</Button></div>
          </article>)}</div></Modal>}
    {volumeOpen && <Modal title="新建分卷" onClose={() => setVolumeOpen(false)} footer={<><Button variant="ghost" onClick={() => setVolumeOpen(false)}>取消</Button><Button onClick={addVolume} disabled={!volumeForm.title.trim()}>创建分卷</Button></>}><div className="form-grid"><Field label="卷名"><Input autoFocus value={volumeForm.title} onChange={(event) => setVolumeForm({ ...volumeForm, title: event.target.value })} placeholder="例如：第一卷 雾港来信" /></Field><Field label="卷摘要"><Textarea rows={5} value={volumeForm.summary} onChange={(event) => setVolumeForm({ ...volumeForm, summary: event.target.value })} placeholder="记录本卷核心目标、状态变化与卷末落点" /></Field></div></Modal>}
    {editingVolume && <Modal title="编辑分卷" onClose={() => setEditingVolume(null)} footer={<>{volumes.length > 1 && <Button variant="danger" onClick={deleteVolume}><Trash2 size={14} /> 删除分卷</Button>}<Button variant="ghost" onClick={() => setEditingVolume(null)}>取消</Button><Button onClick={saveVolume} disabled={!editingVolume.title.trim()}>保存</Button></>}><div className="form-grid"><Field label="卷名"><Input value={editingVolume.title} onChange={(event) => setEditingVolume({ ...editingVolume, title: event.target.value })} /></Field><Field label="卷摘要"><Textarea rows={6} value={editingVolume.summary} onChange={(event) => setEditingVolume({ ...editingVolume, summary: event.target.value })} placeholder="卷摘要会优先进入本卷章节的生成上下文" /></Field></div></Modal>}
  </div>
}
