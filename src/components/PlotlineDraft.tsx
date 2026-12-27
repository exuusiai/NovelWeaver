import { useState } from 'react'
import { createPortal } from 'react-dom'
import { patch } from '../api'
import type { Chapter, Foreshadowing, Plotline, StoryBeat, StoryEvent } from '../types'
import { Button, Field, Input, Modal, Textarea } from './ui'

const types: Record<string, string> = { main: '主线', subplot: '支线', character: '人物弧', mystery: '谜团', romance: '感情线', framework: '叙事框架' }
const statuses: Record<string, string> = { active: '推进中', candidate: '候选', paused: '暂缓', completed: '已收束' }
const priorities: Record<string, string> = { high: '高', normal: '普通', low: '低' }

interface Props {
  line: Plotline
  events: StoryEvent[]
  beats: StoryBeat[]
  chapters: Pick<Chapter, 'id' | 'title'>[]
  clues: Foreshadowing[]
  refresh: () => Promise<void>
}

export function PlotlineDraft({ line, events, beats, chapters, clues, refresh }: Props) {
  const [draft, setDraft] = useState<Plotline>()
  const close = () => setDraft(undefined)
  const save = async () => {
    if (!draft) return
    const { name, summary, type, status, priority } = draft
    await patch('/api/plotlines/' + line.id, { name, summary, type, status, priority })
    await refresh()
    close()
  }
  const card = <div className="inline-draft">
    <div><strong>{line.name}</strong><p>{line.summary}</p></div>
    <Button variant="ghost" aria-label={'微调' + line.name} onClick={() => setDraft({
      ...line, type: line.type === 'sub' ? 'subplot' : line.type, priority: line.priority ?? 'normal',
    })}>微调</Button>
  </div>
  if (!draft) return card
  const linked = events.filter(e => e.plotline_id === line.id)
  const thread = beats.filter(b => b.plotline_id === line.id)
  const ids = new Set([...linked, ...thread].map(row => row.chapter_id).filter(Boolean))
  const related = chapters.filter(c => ids.has(c.id))
  const hints = clues.filter(c => ids.has(c.setup_chapter_id) || ids.has(c.payoff_chapter_id))
  const control = (key: 'status' | 'priority' | 'type', label: string, options: Record<string, string>) =>
    <Field label={label}><select className="input" value={draft[key]} onChange={e => setDraft({ ...draft, [key]: e.target.value })}>
      {!options[draft[key]] && <option value={draft[key]}>{draft[key]}</option>}
      {Object.entries(options).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
    </select></Field>
  return <>{card}{createPortal(<Modal title="微调剧情线" onClose={close}>
    <div className="plotline-spread">
      <section>
        <h2>微调剧情线</h2>
        <Field label="剧情线名称"><Input autoFocus value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></Field>
        <Field label="剧情线描述"><Textarea rows={10} value={draft.summary} placeholder="记录核心问题、转折和这条线的落点…"
          onChange={e => setDraft({ ...draft, summary: e.target.value })} /></Field>
        <div className="plotline-options">{control('type', '类型', types)}{control('status', '状态', statuses)}{control('priority', '优先级', priorities)}</div>
        <footer><Button disabled={!draft.name.trim()} onClick={save}>保存微调</Button><Button variant="ghost" onClick={close}>取消</Button></footer>
      </section>
      <aside aria-label="剧情线关联预览">
        <small>剧情线脉络 · {thread.length} 个节拍</small>
        <h2>{draft.name.trim() || '未命名剧情线'}</h2>
        <p>{types[draft.type] || draft.type} · {statuses[draft.status] || draft.status} · 优先级 {priorities[draft.priority]}</p>
        <h3>关联事件 · {linked.length}</h3>
        {linked.length ? <ol>{linked.map(event => <li key={event.id}><strong>{event.title}</strong>
          <p>{[event.story_time, event.summary].filter(Boolean).join(' · ')}</p></li>)}</ol> : <p>尚未关联事件</p>}
        <h3>相关章节 · {related.length}</h3>
        <p>{related.map(c => c.title).join('、') || '尚未关联章节'}</p>
        <h3>章节伏笔 · {hints.length}</h3>
        {hints.length ? hints.map(c => <p key={c.id}>{c.title}{c.notes && ' · ' + c.notes}</p>) : <p>暂无关联伏笔</p>}
      </aside>
    </div>
  </Modal>, document.body)}</>
}
