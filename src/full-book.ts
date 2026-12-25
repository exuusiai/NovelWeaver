import { chapterGoal } from '../shared/prose'
import { commitProse, retryTransient, streamEvents } from './api'
import type { OutlineChapter } from './components/OutlineTree'
import type { SceneEvent } from './components/SuperAgentCopilot'
import type { FormatType, StoryBeat } from './types'

export function proseQueue(chapters: OutlineChapter[], scope: 'empty' | 'all') {
  return chapters.filter(c => scope === 'all' || c.word_count === 0).sort((a, b) => a.position - b.position)
}

function lines(raw: string, key?: string): string[] {
  let parsed
  try { parsed = JSON.parse(raw || '[]') }
  catch { throw new Error('节拍信息无法读取，请检查本章的线索与保密约束。') }
  const items = key ? parsed?.[key] : parsed
  return Array.isArray(items) ? items.filter(item => typeof item === 'string') : []
}

async function generateChapter(body: unknown, signal: AbortSignal) {
  return retryTransient(async () => {
    signal.throwIfAborted()
    for await (const event of streamEvents<SceneEvent>('/api/v2/super-agent/scene-stream', body, signal, 660000)) {
      if (event.type === 'done') return event.result
    }
    throw new Error('生成流意外中断。')
  }, signal)
}

export async function writeBook({ projectId, formatType, queue, beats, skipReader, signal, onStart, onSaved }: {
  projectId: string
  formatType?: FormatType
  queue: OutlineChapter[]
  beats: StoryBeat[]
  skipReader: boolean
  signal: AbortSignal
  onStart: (chapter: OutlineChapter, index: number) => void
  onSaved: (chapter: OutlineChapter, words: number) => void
}) {
  for (const [index, chapter] of queue.entries()) {
    signal.throwIfAborted()
    onStart(chapter, index)
    const linked = beats.filter(b => b.chapter_id === chapter.id)
    const effect = (key: string) => linked.flatMap(b => lines(b.target_reader_effect, key))
    const beatId = linked[0]?.id
    const body = {
      beatId, replaceChapter: true,
      projectId, chapterId: chapter.id, formatType, targetWords: chapter.target_words,
      goal: [`承接前文，按本章细纲和节拍写完《${chapter.title}》整章正文，不重复章名，不提前展开后续章节。`,
        chapter.detailed_outline?.trim() || (!linked.length ? chapterGoal(chapter) : chapter.summary),
        ...linked.map(b => [b.title, b.goal, b.conflict, b.turn].filter(Boolean).join('；'))].join('\n'),
      canWrite: linked.flatMap(b => lines(b.can_write)),
      secretConstraints: linked.flatMap(b => lines(b.secret_constraints)),
      targetReaderEffect: { shouldNotice: effect('shouldNotice'), shouldSuspect: effect('shouldSuspect'), mustNotKnow: effect('mustNotKnow') },
      skipReader, strictReader: !skipReader, maxRevisions: 1,
    }
    const { guard, prose, readerState, comparison } = await generateChapter(body, signal)
    signal.throwIfAborted()
    if (!guard.passed || !prose.trim()) throw new Error('正文未通过规则检查，请在写作台检查本章信息边界。')
    if (!skipReader && (!readerState || !comparison?.passed)) throw new Error('盲测未通过，请检查本章提纲与读者预期。')
    // Finish the atomic save even if the author pauses before the next chapter.
    await commitProse({
      projectId, formatType, chapterId: chapter.id, baseRevision: chapter.revision,
      beatId, mode: 'replace', prose, readerState,
    })
    onSaved(chapter, prose.replace(/\s/g, '').length)
  }
}
