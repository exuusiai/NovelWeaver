import { arcBadges, chapterArcRoles } from '../../shared/planning'
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Edit3, Plus, Save } from 'lucide-react'
import { patch, post } from '../api'
import type { Chapter, Plotline, StoryBeat, Volume } from '../types'
import { Badge, Button, Input, MarkdownLike, Textarea } from './ui'

export type OutlineChapter = Pick<Chapter, 'id' | 'position' | 'target_words' | 'title' | 'summary' | 'volume_id' | 'detailed_outline' | 'revision' | 'updated_at'> & { word_count: number }

function boundaries(beat: StoryBeat) {
  const parse = (value: string) => {
    try { return JSON.parse(value) } catch { return null }
  }
  const effect = parse(beat.target_reader_effect)
  const list = (items: unknown) => Array.isArray(items) ? items.join('、') : ''
  return [
    ['可写', list(parse(beat.can_write))], ['保密', list(parse(beat.secret_constraints))],
    ['读者应注意', list(effect?.shouldNotice)], ['读者不可知', list(effect?.mustNotKnow)],
  ].filter(([, value]) => value)
}

const splitLabels = { idle: '', running: '拆分中…', queued: '排队中，待前一卷完成', done: '已完成', failed: '拆分失败，可重试' }
export type SplitState = keyof typeof splitLabels

interface Props {
  volumes: Volume[]
  chapters: OutlineChapter[]
  beats: StoryBeat[]
  lines: Plotline[]
  projectId: string
  busy: boolean
  queueing: boolean
  splits: Record<string, SplitState>
  cancelQueued: (id: string) => void
  refresh: () => Promise<void>
  split: (id: string) => void
  editing: boolean
  setEditing: (editing: boolean) => void
}

export function OutlineTree({ volumes, chapters, beats, lines, projectId, busy, queueing, splits, cancelQueued, refresh, split, editing, setEditing }: Props) {
  const roles = useMemo(() => chapterArcRoles(volumes, chapters), [volumes, chapters])
  const navigate = useNavigate()
  const [draft, setDraft] = useState<{ id: string; title: string; text: string }>()
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const close = () => { setDraft(undefined); setEditing(false) }
  const disabled = busy || queueing || editing
  const editor = (item?: Volume | OutlineChapter) => {
    const isVolume = !item || 'order_index' in item
    const text = !item ? '' : isVolume ? item.summary : item.detailed_outline
    const label = isVolume ? '分卷细纲' : '章节细纲'
    if (item && draft?.id !== item.id) return <div className="arc-preview">
      <div>{text ? <MarkdownLike text={text} /> : <p>{item.summary || '尚未填写' + label}</p>}</div>
      <Button variant="ghost" disabled={disabled} onClick={() => {
        setDraft({ id: item.id, title: item.title, text })
        setEditing(true)
      }}><Edit3 size={13} />编辑{label}</Button>
    </div>
    if (!draft) return null
    const save = async () => {
      const fields = { title: draft.title.trim(), expectedUpdatedAt: item?.updated_at }
      if (!item) {
        const row = await post<Volume>(`/api/projects/${projectId}/volumes`, { ...fields, summary: draft.text })
        setExpanded(prev => ({ ...prev, [row.id]: true }))
      } else if (isVolume) await patch('/api/volumes/' + item.id, { ...fields, summary: draft.text })
      else await patch('/api/chapters/' + item.id, { ...fields, detailedOutline: draft.text, baseRevision: item.revision })
      await refresh()
      close()
    }
    return <div className="arc-form">
      <Input aria-label={isVolume ? '卷名' : '章节标题'} value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} />
      <Textarea aria-label={label} rows={7} value={draft.text} onChange={e => setDraft({ ...draft, text: e.target.value })} />
      <div><Button disabled={!draft.title.trim()} onClick={save}><Save size={14} />保存{label}</Button>
        <Button variant="ghost" onClick={close}>取消</Button></div>
    </div>
  }

  const chapterCard = (chapter: OutlineChapter) => {
    const badge = arcBadges[roles.get(chapter.id)!]
    const linked = beats.filter(b => b.chapter_id === chapter.id)
    const params = new URLSearchParams({ chapterId: chapter.id })
    if (linked[0]) params.set('beatId', linked[0].id)
    return <article className="chapter-leaf" key={chapter.id}>
      <header><h4>{chapter.title}</h4>{badge && <Badge tone={roles.get(chapter.id) === 'finale' ? 'teal' : 'amber'}>{badge}</Badge>}<small>{chapter.word_count.toLocaleString()} 字</small>
        <Button variant="secondary" disabled={disabled} onClick={() => navigate('/write?' + params)}>进入写作台写本章 →</Button>
      </header>
      {editor(chapter)}
      {linked.map(beat => {
        const rows = boundaries(beat)
        return <div className="arc-boundaries" key={beat.id}>
          <Badge tone="teal">{lines.find(line => line.id === beat.plotline_id)?.name || '未归线'}</Badge>
          <strong>{beat.title}</strong>
          {rows.length ? rows.map(([label, value]) => <span key={label}>{label} · {value}</span>) : <span>暂未设置读者边界</span>}
        </div>
      })}
      {!linked.length && <small>暂未关联节拍，可在故事线脉络中绑定</small>}
    </article>
  }

  const addVolume = () => {
    setDraft({ id: '', title: '', text: '' })
    setEditing(true)
  }
  return <section className="outline-tree">
    <header><span className="level-number">02</span><h2>分卷细纲</h2><small>{volumes.length} 卷 · {chapters.length} 章</small>
      <Button variant="secondary" disabled={disabled} onClick={addVolume}><Plus size={14} />新建分卷</Button>
    </header>
    {draft?.id === '' && editor()}
    {volumes.map((volume, i) => {
      const children = chapters.filter(c => c.volume_id === volume.id)
      const state = splits[volume.id] ?? 'idle'
      const open = expanded[volume.id] ?? i === 0
      const editingHere = draft && (draft.id === volume.id || children.some(c => c.id === draft.id))
      return <details className="volume-branch" key={volume.id} open={open}
        onToggle={e => {
          const next = e.currentTarget.open
          if (next !== open) setExpanded(prev => ({ ...prev, [volume.id]: next }))
        }}>
        <summary onClick={e => { if (editingHere) e.preventDefault() }}><strong>{volume.title}</strong>{i === volumes.length - 1 && <Badge tone="teal">终卷</Badge>}<span>{children.length} 章 · {volume.character_count.toLocaleString()} 字</span>
          {state !== 'idle' && <small role="status" className={'split-status ' + state}>{splitLabels[state]}</small>}
        </summary>
        {open && <div className="arc-content">
          {editor(volume)}
          <header><span className="level-number">03</span><h3>逐章细纲</h3>
            {state === 'queued' ? <Button variant="secondary" onClick={() => cancelQueued(volume.id)}>取消排队</Button>
              : <Button disabled={busy || editing || state === 'running'} onClick={() => split(volume.id)}>
                {state === 'running' ? '正在拆分本卷…' : '拆分本卷逐章细纲'}
              </Button>}
          </header>
          {children.length ? children.map(chapterCard) : <p className="arc-empty">拆分后，逐章细纲和对应节拍会写入本卷。</p>}
        </div>}
      </details>
    })}
    {chapters.some(c => !c.volume_id) && <details className="volume-branch">
      <summary>未分卷章节</summary><div className="arc-content">{chapters.filter(c => !c.volume_id).map(chapterCard)}</div>
    </details>}
  </section>
}
