import { useState } from 'react'
import { patch } from '../api'
import { Button, Input, Textarea } from './ui'

interface Props {
  name: string
  summary: string
  kind: 'projects' | 'entities' | 'plotlines'
  id: string
  refresh: () => Promise<void>
}

export function InlineDraft({ name, summary, kind, id, refresh }: Props) {
  const [draft, setDraft] = useState<{ name: string; summary: string }>()
  const save = async () => {
    if (!draft) return
    const fields = kind === 'projects' ? { name: draft.name.trim(), premise: draft.summary } : draft
    await patch(`/api/${kind}/${id}`, fields)
    await refresh()
    setDraft(undefined)
  }
  if (!draft) return <div className="inline-draft">
    <div><strong>{name}</strong><p>{summary}</p></div>
    <Button variant="ghost" aria-label={`微调${name}`} onClick={() => setDraft({ name, summary })}>微调</Button>
  </div>
  return <div className="inline-draft editing">
    <Input autoFocus aria-label="名称" value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} />
    <Textarea aria-label={kind === 'projects' ? '核心命题' : '摘要'} rows={3} value={draft.summary} onChange={e => setDraft({ ...draft, summary: e.target.value })} />
    <div><Button disabled={!draft.name.trim()} onClick={save}>保存微调</Button>
      <Button variant="ghost" onClick={() => setDraft(undefined)}>取消</Button></div>
  </div>
}
