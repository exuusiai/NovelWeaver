import { chapterGoal } from '../shared/prose'
import { commitProse, post, retryTransient, streamEvents, userMessage } from './api'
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

type Result = Extract<SceneEvent,{ type: 'done' }>['result']
type Repair = { summary: string; detailedOutline: string; beats: StoryBeat[] }
export type BookRecovery = {
  chapter: OutlineChapter
  best?: Result
  reports: Omit<Result,'prose'>[]
  repairs: string[]
  reason: string
  error?: string
}
export type RecoveryAction = 'retry' | 'continue' | 'studio'
export class BookPaused extends Error {
  recovery: BookRecovery
  constructor(recovery: BookRecovery) {
    super([recovery.reason,recovery.error].filter(Boolean).join(' '))
    this.recovery = recovery
  }
}

function remember(state: BookRecovery, result: Result) {
  const { prose, ...report } = result
  state.reports.push(report)
  // Prefer a draft within the information boundary, then the one with fewer
  // outstanding violations. For ties retain the most recent revision.
  const quality = (r: Result) => (r.guard.passed ? 1000 : 0) + (r.comparison?.passed ? 100 : 0)
    - (r.guard.issues?.filter(i => i.severity === 'hard').length ?? 0)
  if (prose?.trim() && (!state.best || quality(result) >= quality(state.best))) state.best = result
}

async function generateChapter(body: unknown, signal: AbortSignal, state: BookRecovery) {
  return retryTransient(async () => {
    signal.throwIfAborted()
    let draft = ''
    let attempt = 0
    let guard: Result['guard'] = { passed: false }
    let review: Extract<SceneEvent,{ type: 'reader' }>['data'] | undefined
    try {
      for await (const event of streamEvents<SceneEvent>('/api/v2/super-agent/scene-stream', body, signal, 660000)) {
        if (event.type === 'reset') draft = ''
        if (event.type === 'delta') {
          if (attempt !== event.attempt) { draft = ''; attempt = event.attempt; review = undefined; guard = { passed: false } }
          draft += event.text
        }
        if (event.type === 'guard') guard = event.data
        if (event.type === 'reader') review = event.data
        if (event.type === 'stage' && event.stage === 'rewriting' && draft) {
          remember(state,{ prose: draft, guard, readerState: null, comparison: null, ...review, attempts: attempt, elapsedMs: event.elapsedMs })
        }
        if (event.type === 'done') return event.result
      }
      throw new Error('生成流意外中断。')
    } catch (e) {
      if (draft.trim()) remember(state,{ prose: draft, guard, readerState: null, comparison: null, ...review, attempts: attempt, elapsedMs: 0 })
      throw e
    }
  }, signal)
}

type Options = {
  projectId: string
  formatType?: FormatType
  queue: OutlineChapter[]
  beats: StoryBeat[]
  skipReader: boolean
  autoRepair?: boolean
  resume?: { recovery: BookRecovery; action: RecoveryAction; userHint?: string }
  signal: AbortSignal
  onStart: (chapter: OutlineChapter, index: number) => void
  onSaved: (chapter: OutlineChapter, words: number, needsReview?: boolean) => void
  onProgress?: (message: string) => void
  onRepair?: (chapter: OutlineChapter, summary: string) => void
  onCheckpoint?: (recovery: BookRecovery) => void
}

function chapterRequest(chapter: OutlineChapter, linked: StoryBeat[], options: Options) {
  const effect = (key: string) => linked.flatMap(b => lines(b.target_reader_effect, key))
  return {
    beatId: linked[0]?.id, replaceChapter: true,
    projectId: options.projectId, chapterId: chapter.id, formatType: options.formatType, targetWords: chapter.target_words,
    goal: ['承接前文，按本章细纲和节拍写完《' + chapter.title + '》整章正文，不重复章名，不提前展开后续章节。',
      chapter.detailed_outline?.trim() || (!linked.length ? chapterGoal(chapter) : chapter.summary),
      ...linked.map(b => [b.title, b.goal, b.conflict, b.turn].filter(Boolean).join('；'))].join('\n'),
    canWrite: linked.flatMap(b => lines(b.can_write)),
    secretConstraints: linked.flatMap(b => lines(b.secret_constraints)),
    targetReaderEffect: { shouldNotice: effect('shouldNotice'), shouldSuspect: effect('shouldSuspect'), mustNotKnow: effect('mustNotKnow') },
    skipReader: options.skipReader, strictReader: !options.skipReader, maxRevisions: 2,
  }
}

export async function writeBook(options: Options) {
  const { projectId, formatType, queue, beats, skipReader, signal, onStart, onSaved, onProgress, onCheckpoint } = options
  for (const [index, original] of queue.entries()) {
    signal.throwIfAborted()
    const resume = index === 0 ? options.resume : undefined
    if (resume && resume.recovery.chapter.id !== original.id) throw new BookPaused(resume.recovery)
    const state: BookRecovery = resume ? structuredClone(resume.recovery)
      : { chapter: original, reports: [], repairs: [], reason: '本章生成中断。' }
    let linked = beats.filter(b => b.chapter_id === original.id)
    let chapter = state.chapter
    const number = '第 ' + (chapter.position + 1) + ' 章'
    onStart(chapter,index)
    const save = async (result: Result, needsReview = false) => {
      signal.throwIfAborted()
      // Let an in-flight atomic save finish, even if paused before the next chapter.
      await commitProse({ projectId, formatType, chapterId: chapter.id, baseRevision: chapter.revision,
        beatVersions: Object.fromEntries(linked.map(b => [b.id,b.updated_at])),
        expectedOutline: needsReview ? undefined : chapter.detailed_outline ?? '',
        beatId: linked[0]?.id, mode: 'replace', prose: result.prose, needsReview,
        readerState: needsReview ? null : result.readerState })
      onSaved(chapter,result.prose.replace(/\s/g,'').length,needsReview)
    }
    const repair = async (userHint?: string) => {
      const last = state.reports.at(-1)
      onProgress?.(number + state.reason + ' Agent 正在自动修复本章提纲并重写…')
      const fixed = await post<Repair>('/api/v2/projects/' + projectId + '/chapters/' + chapter.id + '/repair-outline', {
        baseRevision: chapter.revision, expectedOutline: chapter.detailed_outline ?? '',
        beatVersions: Object.fromEntries(linked.map(b => [b.id,b.updated_at])),
        failureReason: [state.reason,last?.comparison?.verdict,last?.comparison?.summary,last?.comparison?.rationale].filter(Boolean).join(' '),
        readerSummary: [last?.readerState?.summary,last?.readerState?.naturalReaction].filter(Boolean).join('\n'),
        rewriteGuidance: last?.comparison?.rewriteGuidance ?? '', guardIssues: last?.guard.issues ?? [], userHint,
      },signal).catch(error => {
        state.repairs.push(signal.aborted ? '修复已暂停。' : '修复请求未完成，保留最近的草稿。')
        throw error
      })
      if (!fixed.detailedOutline || !Array.isArray(fixed.beats)) throw new Error('提纲修复结果不完整。')
      state.chapter = chapter = { ...chapter, detailed_outline: fixed.detailedOutline }
      linked = fixed.beats
      state.repairs.push(fixed.summary)
      onCheckpoint?.(state)
      options.onRepair?.(chapter,fixed.summary)
      onProgress?.(number + '提纲已修复，正在重写…')
    }
    try {
      if (resume && resume.action !== 'retry') {
        if (state.best) await save(state.best,true)
        else if (resume.action === 'continue') throw new Error('当前没有可保存的草稿。')
        if (resume.action === 'studio') return
        continue
      }
      state.error = undefined
      if (resume) await repair(resume.userHint)
      // A manual retry spends only the explicitly requested round.
      const rounds = resume || options.autoRepair === false ? 1 : 2
      for (let round = 0; round < rounds; round++) {
        signal.throwIfAborted()
        if (round > 0) await repair()
        const result = await generateChapter(chapterRequest(chapter,linked,options), signal, state)
        remember(state,result)
        const hard = !result.guard.passed || !result.prose?.trim()
        const blind = !skipReader && (!result.readerState || !result.comparison?.passed ||
          result.exitLevel === 'exit_2_replan' || result.comparison.exitLevel === 'exit_2_replan')
        if (!hard && !blind) {
          await save(result)
          break
        }
        state.reason = hard ? '正文未通过规则检查。' : '盲测未通过。'
        onCheckpoint?.(state)
        if (round + 1 === rounds) throw new BookPaused(state)
      }
    } catch (error) {
      if (error instanceof BookPaused || signal.aborted && !state.best) throw error
      state.error = signal.aborted ? '已暂停，保留最近的草稿。' : userMessage(error)
      throw new BookPaused(state)
    }
  }
}
