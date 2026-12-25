import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowUpRight, Feather, Loader2, Paperclip, Plus, Sparkles, Trash2, X } from 'lucide-react'
import { longFormat, longFormats, maxParts, maxUnits, structureUnits, type LongFormat } from '../../shared/formats'
import { post, remove, reportError, upload } from '../api'
import { Button, IconButton } from '../components/ui'
import { LiveBlueprint } from '../components/LiveBlueprint'
import { ProjectSpine } from '../components/ProjectSpine'
import { reduceMotion, transition } from '../flow'
import { modes } from '../formats'
import { useProject } from '../project-context'
import type { Project } from '../types'

type Reference = { reference: string; truncated: boolean }

export default function CreateHome() {
  const { projects, setProjectId, reloadProjects, addProject } = useProject()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const [selection, setSelection] = useState<LongFormat>(() => longFormat(params.get('new')))
  const mode = modes[selection]
  const [part, unit] = structureUnits[selection]
  const dialog = useRef<HTMLDialogElement>(null)
  const [title, setTitle] = useState('')
  const [goal, setGoal] = useState('100000')
  const [parts, setParts] = useState('3')
  const [units, setUnits] = useState('10')
  const [tags, setTags] = useState<string[]>([])
  const [prompt, setPrompt] = useState('')
  const [file, setFile] = useState<File>()
  const [dragging, setDragging] = useState(false)
  const [phase, setPhase] = useState('')
  const [error, setError] = useState('')
  const [docking, setDocking] = useState<Project>()
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    void reloadProjects().catch(reportError)
    return () => { mounted.current = false }
  }, [reloadProjects])
  useEffect(() => {
    if (params.has('new')) {
      dialog.current?.showModal()
      setParams({}, { replace: true })
    }
  }, [params, setParams])
  const close = () => {
    if (!phase) transition('close', () => dialog.current?.close())
  }
  const toggle = (tag: string) => setTags(values => values.includes(tag) ? values.filter(t => t !== tag) : [...values, tag])
  const attach = (next?: File) => {
    if (phase || !next) return
    if (!/\.(txt|md|docx)$/i.test(next.name) || !next.size || next.size > 5 * 1024 * 1024) {
      setFile(undefined)
      setError('请选择 5 MB 以内、含有文字的 TXT、MD 或 DOCX 文件。')
      return
    }
    setError('')
    setFile(next)
  }
  const enter = (project: Project, create = false, reference?: string) => {
    transition('dock', () => {
      if (create) addProject(project, reference === undefined ? undefined : {
        reference, prompt: prompt.trim(), suggestTitle: !title.trim(),
      })
      else setProjectId(project.id)
      navigate('/storyline')
      window.scrollTo(0, 0)
      requestAnimationFrame(() => document.querySelector<HTMLElement>('.page-heading h1')?.focus())
    })
  }
  const create = async (ai: boolean) => {
    if (phase) return
    setError('')
    try {
      setPhase('正在整理灵感…')
      const reference = ai && file ? (await upload<Reference>('/api/v2/reference', file)).reference : ''
      const idea = prompt.trim()
      const data = {
        name: title.trim() || Array.from(idea.split(/[。！？\n]/)[0]).slice(0, 20).join('') || file?.name.replace(/\.[^.]+$/, '') || `新作 · ${mode.label}`,
        genre: tags.join(' · '), premise: idea, formatType: selection, wordGoal: Number(goal),
        plannedParts: Number(parts), unitsPerPart: Number(units),
      }
      const project = await post<Project>('/api/projects', data)
      if (project.format_type !== selection) throw new Error('项目体裁与选择不一致，已停止生成。请刷新后检查项目。')
      if (!mounted.current) return
      if (!reduceMotion()) {
        setDocking(project)
        await new Promise(resolve => window.setTimeout(resolve, 180))
      }
      if (mounted.current) enter(project, true, ai ? reference : undefined)
    } catch (caught) {
      setDocking(undefined)
      setPhase('')
      setError((caught as Error).message)
    }
  }
  const deleteProject = async (project: Project) => {
    if (!window.confirm(`确定永久删除《${project.name}》及其全部内容吗？此操作无法撤销。`)) return
    await remove(`/api/projects/${project.id}`)
    await reloadProjects()
  }

  return <div className="create-home">
    <section className="home-library" aria-labelledby="library-title">
      <header className="launch-heading">
        <div className="edition"><Feather size={16} /> NovelWeaver · Story Studio</div>
        <h2 id="library-title">今天，想写一个怎样的故事？</h2>
      </header>
      <div className="shelf-label">我的书架 <span>{String(projects.length).padStart(2, '0')}</span></div>
      <div className="library-grid">
        <button className="new-book" aria-label="创作新项目" aria-haspopup="dialog" onClick={() => transition('open', () => dialog.current?.showModal())}>
          <Plus size={32} strokeWidth={1.4} /><strong>创作新项目</strong><span>小说 · 剧本 · 游戏文案</span>
        </button>
        {projects.map((project, i) => {
          const format = longFormat(project.format_type)
          const Icon = modes[format].icon
          return <article key={project.id} className={'library-card ' + format}>
            <button className="enter-project" onClick={e => {
              e.currentTarget.dataset.opening = ''
              enter(project)
            }}>
              <span className="cover-index"><Icon size={17} /> N° {String(i + 1).padStart(2, '0')}</span>
              <ProjectSpine project={project} />
              <span>{project.chapter_count ?? 0} {structureUnits[format][1]} <ArrowUpRight size={16} /></span>
            </button>
            <IconButton label={`删除项目《${project.name}》`} onClick={() => deleteProject(project)}><Trash2 size={15} /></IconButton>
          </article>
        })}
      </div>
      {!projects.length && <p className="library-empty">创建后，作品会保存在这里。</p>}
    </section>

    <dialog className={'launcher' + (docking ? ' is-docking' : '')} aria-labelledby="launch-title" ref={dialog}
      onCancel={e => { e.preventDefault(); close() }}>
      <form onSubmit={event => {
        event.preventDefault()
        void create((event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') !== 'blank')
      }}>
        <header><h1 id="launch-title">基本设定</h1><IconButton type="button" disabled={!!phase} label="返回书架" onClick={close}><X size={18} /></IconButton></header>
        <fieldset disabled={!!phase} className="launch-fields">
          <legend className="sr-only">选择长篇体裁与灵感</legend>
          <div className="launch-formats" role="group" aria-label="选择长篇体裁">
            {longFormats.map(id => {
              const Icon = modes[id].icon
              return <button type="button" key={id} className={`launch-format ${id}`} aria-pressed={selection === id}
                onClick={() => { if (selection !== id) { setSelection(id); setTags([]) } }}>
                <Icon size={17} />{modes[id].label}
              </button>
            })}
          </div>
          <label>作品书名<input autoFocus className="input" placeholder="可选，留空由 AI 起名" value={title} maxLength={100} onChange={e => setTitle(e.target.value)} /></label>
          <div className="word-settings">
            <label htmlFor="word-goal">目标总字数</label>
            <div>{[10, 30, 50, 100].map(n => <button type="button" key={n} aria-pressed={+goal === n * 10000}
              onClick={() => setGoal(String(n * 10000))}>{n}万</button>)}
              <input className="input" id="word-goal" type="number" min={1} max={100000000} required placeholder="自定义" value={goal} onChange={e => setGoal(e.target.value)} />
            </div>
          </div>
          <div className="structure-fields">
            <label>预计{part}数<input className="input" type="number" min={1} max={maxParts} required value={parts} onChange={e => setParts(e.target.value)} /></label>
            <label>每{part}预计{unit}数<input className="input" type="number" min={1} max={maxUnits} required value={units} onChange={e => setUnits(e.target.value)} /></label>
          </div>
          <div><label htmlFor="idea">一句话核心灵感</label>
            <div className={`prompt-sheet ${dragging ? 'is-dragging' : ''}`}
              onDragOver={event => { event.preventDefault(); setDragging(true) }}
              onDragLeave={() => setDragging(false)}
              onDrop={event => { event.preventDefault(); setDragging(false); attach(event.dataTransfer.files[0]) }}>
              <div className="genre-chips" role="group" aria-label="题材与风格">
                {mode.tags.map(tag => <button type="button" key={tag} aria-pressed={tags.includes(tag)}
                  aria-label={tags.includes(tag) ? '移除' + tag : tag} onClick={() => toggle(tag)}>{tag}</button>)}
              </div>
              <textarea id="idea" rows={2} maxLength={30000} value={prompt} onChange={e => setPrompt(e.target.value)}
                placeholder="一个人物，一个困境，或一个改变一切的选择…" />
              <div className="reference-row">
                <label className="reference-drop" htmlFor="reference"><Paperclip size={15} />
                  <span>{file ? file.name : '点击或拖入参考文稿'}</span>
                  <input id="reference" type="file" accept=".txt,.md,.docx" className="sr-only"
                    onChange={e => { attach(e.target.files?.[0]); e.target.value = '' }} />
                </label>
                {file ? <><IconButton type="button" label="移除参考文件" onClick={() => setFile(undefined)}><X size={15} /></IconButton>
                  <small>仅用于 AI 初始化，摘取前 12,000 字</small></> : <small>TXT · MD · DOCX</small>}
                <span className="prompt-count">{prompt.length} / 30,000</span>
              </div>
            </div>
          </div>
        </fieldset>
        {error && <p role="alert" className="form-error">{error}</p>}
        <footer>
          <Button type="submit" className="launch-cta" disabled={!!phase} aria-live="polite">
            {phase ? <><Loader2 size={17} className="spin" />{phase}</> : <><Sparkles size={17} />AI 一键初始化世界观与大纲</>}
          </Button>
          <Button type="submit" value="blank" variant="ghost" disabled={!!phase}>直接进入空白工作台</Button>
        </footer>
      </form>
      <LiveBlueprint format={selection} title={title} words={Math.min(100000000, Math.max(1, Math.floor(+goal)))}
        parts={Math.min(maxParts, Math.max(1, Math.floor(+parts)))} units={Math.min(maxUnits, Math.max(1, Math.floor(+units)))} />
      {docking && <div className="docking-book"><ProjectSpine project={docking} /></div>}
    </dialog>
  </div>
}
