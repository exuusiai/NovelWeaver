import { useState } from 'react'
import { GitMerge, History, RotateCcw, Split } from 'lucide-react'
import { api, post, userMessage } from '../api'
import { mergeSelection } from '../lib/merge-selection'
import type { Entity, EntityEdit } from '../types'
import { Button, Field, Input, Modal } from './ui'

export type DuplicateSuggestion = {
  reason: string; sharedAliases: string[]
  members: Array<{ id: string; name: string; mentions: number; updated_at: string }>
}
type Mode = 'rename' | 'merge' | 'split' | 'batch'
type Props = {
  projectId: string; entities: Entity[]; current: Entity; suggestions: DuplicateSuggestion[]
  initial: Mode; history: EntityEdit[]; onClose: () => void
  refresh: (id?: string) => Promise<void>; labelType: (type: string) => string
}
type Choice = { selected: boolean; target: string }
const groupKey = (group: DuplicateSuggestion) => JSON.stringify(group.members.map(m => [m.id, m.updated_at]))

export function EntityCorrections({ projectId, current, entities, suggestions, initial, history, onClose, refresh, labelType }: Props) {
  const root = '/api/projects/' + projectId
  const [mode, setMode] = useState(initial)
  const [name, setName] = useState(current.name)
  const [target, setTarget] = useState(current.id)
  const [source, setSource] = useState('')
  const [link, setLink] = useState(false)
  const [edits, setEdits] = useState(history)
  const [choices, setChoices] = useState<Record<string, Choice>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const choice = (group: DuplicateSuggestion) => choices[groupKey(group)] ?? { selected: false, target: group.members[0].id }
  const select = (group: DuplicateSuggestion, patch: Partial<Choice>) =>
    setChoices(prev => ({ ...prev, [groupKey(group)]: { ...choice(group), ...patch } }))
  const { selected, blocked, all } = mergeSelection(suggestions, group => choice(group).selected)
  const allSelected = selected.length === all.size
  const toggleAll = () => setChoices(Object.fromEntries(suggestions.map(group => [
    groupKey(group), { ...choice(group), selected: !allSelected && all.has(group) },
  ])))
  const act = async (work: () => Promise<void>) => {
    setError(''); setNotice(''); setBusy(true)
    try { await work() }
    catch (e) { setError(userMessage(e)) }
    finally { setBusy(false) }
  }
  const reload = async (preferred?: string) => {
    await refresh(preferred)
    setEdits(await api<EntityEdit[]>(root + '/entity-edits'))
  }
  const switchTab = (next: Mode) => {
    setMode(next); setName(next === 'split' ? '' : current.name); setSource(''); setTarget(current.id)
    setError(''); setNotice('')
  }
  const merge = (targetId: string, members: Array<{ id: string; updated_at: string }>) => ({
    targetId, sourceIds: members.map(m => m.id).filter(id => id !== targetId),
    versions: Object.fromEntries(members.map(m => [m.id, m.updated_at])),
  })
  const submit = () => act(async () => {
    if (mode === 'batch') {
      const groups = selected.map(g => merge(choice(g).target, g.members))
      const { results } = await post<{ results: { entity: Entity }[] }>(root + '/entities/merge-batch', { groups })
      setChoices({})
      await reload(results[0].entity.id)
      setNotice(`已合并 ${results.length} 组，可在下方逐组撤销。`)
      return
    }
    let preferred = current.id
    if (mode === 'merge') {
      const result = await post<{ entity: Entity }>(root + '/entities/merge', merge(target, entities.filter(e => [target,source].includes(e.id))))
      preferred = result.entity.id
    } else if (mode === 'rename') await post('/api/entities/' + current.id + '/rename', { name: name.trim(), aliases: [] })
    else await post('/api/entities/' + current.id + '/split', { name: name.trim(), type: current.type, linkAsIdentity: link })
    await refresh(preferred)
    onClose()
  })
  const valid = mode === 'batch' ? selected.length > 0 : mode === 'merge'
    ? target !== source && [target,source].every(id => entities.some(e => e.id === id)) : Boolean(name.trim())
  const option = (e: Entity) => <option key={e.id} value={e.id}>{e.name} · {labelType(e.type)}</option>
  return <Modal title="实体纠错与修订历史" onClose={() => !busy && onClose()} footer={<>
    {error && <div role="alert" className="form-error">{error}<Button variant="ghost" onClick={() => act(() => reload())}>刷新档案</Button></div>}
    {notice && <span role="status">{notice}</span>}
    <Button variant="ghost" disabled={busy} onClick={onClose}>关闭</Button>
    <Button disabled={busy || !valid} onClick={submit}>{mode === 'batch' ? `批量合并已选（${selected.length} 组）`
      : mode === 'merge' ? '确认合并' : mode === 'rename' ? '确认重命名' : '确认拆分'}</Button>
  </>}>
    <div className="correction-tabs">
      {([['rename','重命名',History],['merge','合并别名',GitMerge],['split','拆分实体',Split],['batch','批量审阅候选合并',GitMerge]] as const)
        .map(([key,label,Icon]) => <button key={key} disabled={busy} className={key === mode ? 'active' : ''} onClick={() => switchTab(key)}><Icon size={14} />{label}</button>)}
    </div>
    {mode === 'batch' ? <div className="batch-review">
      <p>{suggestions.length ? '选择要合并的组，确认保留的档案。其余条目会转为别名，关联记录随之迁移。' : '暂无待审阅的候选合并。'}</p>
      {suggestions.length > 1 && <div className="entity-selection-bar" role="group" aria-label="选择合并组">
        <Button variant="secondary" disabled={busy} onClick={toggleAll}>{allSelected ? '取消全选' : '全选'}</Button>
        <span aria-live="polite">已选 {selected.length} / {suggestions.length} 组</span>
      </div>}
      {suggestions.map(group => {
        const { selected, target } = choice(group)
        const conflict = blocked.has(group)
        const names = group.members.map(m => m.name).join(' / ')
        return <article key={groupKey(group)}>
          <label><input type="checkbox" checked={selected} disabled={busy || conflict} onChange={e => select(group, { selected: e.target.checked })} />{names}</label>
          <small>{group.reason} · {group.sharedAliases.join('、')}<br />{group.members.map(m => m.name + ' ' + m.mentions + ' 次').join(' · ')}
            {conflict && ' · 有档案已在其他组选中'}</small>
          <Field label="保留为"><select className="input" value={target} disabled={busy} onChange={e => select(group, { target: e.target.value })}>
            {group.members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select></Field>
          <Button variant="ghost" disabled={busy || conflict} onClick={() => act(async () => {
            await post(root + '/entities/duplicate-suggestions/dismiss', { ids: group.members.map(m => m.id) })
            await refresh()
          })}>忽略 / 不是同一人</Button>
        </article>
      })}
    </div> : mode === 'merge' ? <>
      <Field label="保留为"><select className="input" value={target} onChange={e => {
        if (e.target.value === source) setSource(target)
        setTarget(e.target.value)
      }}>{entities.map(option)}</select></Field>
      <Field label="合并此条目"><select className="input" value={source} onChange={e => setSource(e.target.value)}>
        <option value="">选择要并入的档案</option>{entities.filter(e => e.id !== target).map(option)}
      </select></Field>
      <p className="correction-note">关联记录和别名将迁移到保留项。原条目会被移除，可撤销。</p>
    </> : <>
      <Field label={mode === 'rename' ? '新规范名称' : '拆出的新实体名称'}><Input value={name} onChange={e => setName(e.target.value)} /></Field>
      {mode === 'split' && <label className="identity-option"><input type="checkbox" checked={link} onChange={e => setLink(e.target.checked)} />保留为同一人的独立身份</label>}
    </>}
    <section className="edit-history"><h3>修订历史</h3>{edits.filter(edit => !edit.undone).map(edit => <article key={edit.id}>
      <div><strong>{edit.action === 'semantic-audit' ? '语义整理' : edit.action === 'rename' ? '重命名' : edit.action === 'merge' ? '实体合并' : '实体拆分'} {String(edit.payload.label || edit.payload.newName || '')}</strong><small>{new Date(edit.created_at).toLocaleString('zh-CN')}</small></div>
      <Button variant="ghost" disabled={busy} onClick={() => act(async () => {
        await post('/api/entity-edits/' + edit.id + '/undo', {})
        await reload(); setNotice('已撤销修订。')
      })}><RotateCcw size={14} />撤销</Button>
    </article>)}</section>
  </Modal>
}
