import { useState } from 'react'
import { Copy } from 'lucide-react'
import { copyText, patch, post } from '../api'
import type { Chapter } from '../types'
import { Button, IconButton } from './ui'

export function CopyCandidate({ text }: { text: string }) {
  return <IconButton label="复制候选" onClick={() => copyText(text)}><Copy size={15} /></IconButton>
}

type Destination = '正文' | '细纲' | '全书大纲'
export interface NewChapterTarget {
  label: string
  write: (source: Chapter, prose: string, readerState?: unknown) => Promise<Chapter>
}

interface Props {
  newChapter?: NewChapterTarget
  projectId: string
  destination: Destination
  text: string
  disabled?: boolean
  chapter?: Chapter | null
  prepare?: () => Promise<Chapter | null>
  onSaved?: () => Promise<void>
}

export function WriteCandidate({ projectId, destination, chapter, prepare, onSaved, disabled, text, newChapter }: Props) {
  const [saved, setSaved] = useState('')
  const [writing, setWriting] = useState(false)
  const write = async (create = false) => {
    const content = text.trim()
    if (!content || saved || disabled) return
    if (destination === '全书大纲') {
      await post(`/api/projects/${projectId}/outlines`, { content, status: 'current' })
      setSaved('已写入新版本，可在大纲页切回旧版。')
    } else {
      const source = prepare ? await prepare() : chapter
      if (!source || source.id !== chapter?.id || source.project_id !== projectId)
        throw new Error('目标章节已变更，请重新选择。')
      if (create && newChapter && destination === '正文') {
        const row = await newChapter.write(source, content)
        setSaved(`已写入「${row.title}」。`)
        return
      }
      const outline = destination === '细纲'
      const previous = outline ? source.detailed_outline : source.content
      const next = [previous, content].filter(Boolean).join('\n\n')
      await patch(`/api/chapters/${source.id}`, {
        baseRevision: source.revision, expectedUpdatedAt: source.updated_at,
        ...(outline ? { detailedOutline: next } : { content: next }),
      })
      setSaved(`已追加到《${source.title}》${destination}，可在历史版本中恢复。`)
      await onSaved?.()
    }
  }
  const adopt = async (create: boolean) => {
    setWriting(true)
    try { await write(create) } finally { setWriting(false) }
  }
  return <div className="write-actions">
    {saved ? <span role="status">{saved}</span> :
      <>
        <Button disabled={disabled || writing || !text.trim()} onClick={() => adopt(false)}>
          {destination === '正文' && chapter ? `写入「${chapter.title}」` : `一键写入${destination}`}
        </Button>
        {destination === '正文' && newChapter && <Button variant="secondary"
          disabled={disabled || writing || !text.trim()} onClick={() => adopt(true)}>{newChapter.label}</Button>}
      </>}
    <CopyCandidate text={text} />
  </div>
}
