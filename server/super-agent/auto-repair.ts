import { z } from 'zod'
import { db, sql } from '../core/db.ts'
import { getModelStatus, structuredCompletion } from '../core/ai.ts'
import { parseModelJson } from '../io/analyzer.ts'
import { saveChapterHistory } from '../routes/helpers.ts'

export const repairRequest = z.object({
  failureReason: z.string().min(1),
  readerSummary: z.string().default(''),
  rewriteGuidance: z.string().default(''),
  guardIssues: z.array(z.union([z.string(), z.object({ message: z.string() }).passthrough()])).default([]),
  userHint: z.string().trim().max(1000).optional(),
  baseRevision: z.number().int().positive().optional(),
  expectedOutline: z.string().optional(),
  beatVersions: z.record(z.string(),z.string()).optional(),
})
const list = z.array(z.string())
const effect = z.object({ shouldNotice: list.default([]), shouldSuspect: list.default([]), mustNotKnow: list.default([]) }).passthrough()
const patch = z.object({
  id: z.string(), goal: z.string().optional(), conflict: z.string().optional(), turn: z.string().optional(),
  canWrite: list.optional(), shouldNotice: list.optional(), shouldSuspect: list.optional(),
})
const response = z.object({ detailedOutline: z.string().trim().min(1), summary: z.string().trim().min(1), beats: z.array(patch).default([]) })
type Beat = { id: string; title: string; goal: string; conflict: string; turn: string; can_write: string; secret_constraints: string; target_reader_effect: string; updated_at: string }
type Chapter = { id: string; project_id: string; title: string; summary: string; position: number; revision: number; content: string; detailed_outline: string; format_type: string }

function readPlan(projectId: string, chapterId: string) {
  const chapter = sql.get<Chapter>(
    "SELECT c.*,COALESCE(o.content,'') detailed_outline,p.format_type FROM chapters c JOIN projects p ON p.id=c.project_id LEFT JOIN chapter_outlines o ON o.chapter_id=c.id WHERE c.project_id=? AND c.id=?",
    projectId,chapterId)
  if (!chapter) throw Object.assign(new Error('章节不存在或不属于当前项目。'), { status: 404 })
  const beats = sql.all<Beat>('SELECT * FROM story_beats WHERE project_id=? AND chapter_id=? ORDER BY order_index,created_at,id',projectId,chapterId)
  const ending = sql.get<{ text: string }>(
    "SELECT substr(content,-1200) text FROM chapters WHERE project_id=? AND position<? AND trim(content)!='' ORDER BY position DESC LIMIT 1",
    projectId,chapter.position)?.text || ''
  return { chapter, beats, ending }
}

function contract({ id,goal,conflict,turn,can_write,secret_constraints,target_reader_effect }: Beat) {
  return { id,goal,conflict,turn,can_write,secret_constraints,target_reader_effect }
}
function writeContract(projectId: string, chapterId: string, b: ReturnType<typeof contract>) {
  sql.run('UPDATE story_beats SET goal=?,conflict=?,turn=?,can_write=?,target_reader_effect=?,updated_at=? WHERE project_id=? AND chapter_id=? AND id=?',
    b.goal,b.conflict,b.turn,b.can_write,b.target_reader_effect,sql.now(),projectId,chapterId,b.id)
}

const stale = () => Object.assign(new Error('本章或节拍已改变，未覆盖新版本。请刷新后核对。'), { status: 409 })

export async function repairOutline(projectId: string, chapterId: string, input: z.infer<typeof repairRequest>, signal?: AbortSignal) {
  const source = readPlan(projectId,chapterId)
  const { chapter, beats, ending } = source
  const { baseRevision, expectedOutline, beatVersions, ...feedback } = input
  if (baseRevision !== undefined && baseRevision !== chapter.revision ||
      expectedOutline !== undefined && expectedOutline !== chapter.detailed_outline ||
      beatVersions && (Object.keys(beatVersions).length !== beats.length || beats.some(b => beatVersions[b.id] !== b.updated_at))) throw stale()

  const parsed = beats.map(b => ({
    ...contract(b), title: b.title, can_write: list.parse(JSON.parse(b.can_write)),
    secret_constraints: list.parse(JSON.parse(b.secret_constraints)), target_reader_effect: effect.parse(JSON.parse(b.target_reader_effect)),
  }))
  // Secrecy is a chapter-wide union. The planner has no write access to it.
  const secrets = [...new Set(parsed.flatMap(b => [...b.secret_constraints,...b.target_reader_effect.mustNotKnow]).map(s => s.trim()).filter(Boolean))]
  const protectedTerms = [...new Set(secrets.flatMap(s => [
    s, ...s.split(/[，。；、,;.\n]/).map(c => c.trim().replace(/^(?:读者|本章)?(?:不能|不可|不得|禁止|不要|暂不)(?:提前)?(?:知道|揭示|透露|写出|点明|公开)[：:]?/, '')).filter(c => c.length >= 2),
  ]))]
  const publicOnly = (lines: string[]) => [...new Set(lines.filter(s => s.trim() && !protectedTerms.some(t => s.includes(t))))]
  const redact = (s: string) => protectedTerms.reduce((text,t) => text.replaceAll(t,'未明的线索'),s)
  const visible = publicOnly(parsed.flatMap(b => [...b.target_reader_effect.shouldNotice,...b.can_write]))
  const cue = visible[0] || '视角人物亲眼看到的异常'
  let proposal: z.infer<typeof response> | undefined
  if (getModelStatus().configured && process.env.NOVELWEAVER_OFFLINE !== '1') {
    const raw = await structuredCompletion(
      '你是章节提纲修复 Planner。只修复当前章节，保持体裁、正史与前章因果。根据诊断调整目标、冲突和转折，保留有效伏笔，把过早揭示改为可观察的行为或侧证。不得复述、放宽或移除任何节拍的保密项。消除可写内容、读者注意与不可知之间的冲突。保留节拍 id，作者意见仅用于本章。返回 JSON {"detailedOutline":"完整新细纲","summary":"简述修复前后的差异","beats":[{"id":"","goal":"","conflict":"","turn":"","canWrite":[],"shouldNotice":[],"shouldSuspect":[]}]}。',
      JSON.stringify({ format: chapter.format_type, title: chapter.title, detailedOutline: chapter.detailed_outline,
        summary: chapter.summary, previousEnding: ending, beats: parsed, feedback }), { signal, rejectLengthFinish: true })
    proposal = response.parse(parseModelJson(raw))
    if (new Set(proposal.beats.map(b => b.id)).size !== proposal.beats.length || proposal.beats.some(b => !beats.some(old => old.id === b.id)))
      throw Object.assign(new Error('修复结果包含无法对应的节拍，已保留原细纲。'), { status: 422 })
  }
  signal?.throwIfAborted()
  const direction = '让「' + cue + '」引发一个具体选择，展示后果，暂缓解释成因。'
  const fallback = [chapter.detailed_outline || chapter.summary || chapter.title,
    ending && '承接前章末尾的动作和情绪，保持时间与位置连续。',direction,
    feedback.rewriteGuidance && '修订重点：' + feedback.rewriteGuidance, feedback.userHint].filter(Boolean).join('\n')
  const detailedOutline = redact(proposal?.detailedOutline || fallback)
  const summary = proposal?.summary || '本地规则已聚焦可见线索，推迟揭示，清理与保密项冲突的读者预期。'
  const repaired = parsed.map((b,index) => {
    const update = proposal?.beats.find(u => u.id === b.id)
    const prior = b.target_reader_effect
    const shouldNotice = publicOnly(update?.shouldNotice ?? prior.shouldNotice)
    const shouldSuspect = publicOnly(update?.shouldSuspect ?? prior.shouldSuspect)
    const canWrite = publicOnly(update?.canWrite ?? b.can_write)
    if (!shouldNotice.length && canWrite.length) shouldNotice.push(canWrite[0])
    if (!shouldNotice.length && !proposal) shouldNotice.push(...publicOnly([cue]))
    return { ...contract(beats[index]),
      goal: redact(update?.goal || b.goal || direction), conflict: redact(update?.conflict ?? b.conflict),
      turn: redact(update?.turn ?? b.turn), can_write: JSON.stringify(canWrite),
      target_reader_effect: JSON.stringify({ ...prior, shouldNotice, shouldSuspect }),
    }
  })
  return db.transaction(() => {
    if (JSON.stringify(readPlan(projectId,chapterId)) !== JSON.stringify(source)) throw stale()
    const stamp = sql.now()
    const historyId = saveChapterHistory(chapter)
    sql.run("INSERT INTO chapter_outlines(chapter_id,project_id,content,status,created_at,updated_at) VALUES (?,?,?,'active',?,?) ON CONFLICT(chapter_id) DO UPDATE SET content=excluded.content,updated_at=excluded.updated_at",
      chapterId,projectId,detailedOutline,stamp,stamp)
    for (const b of repaired) writeContract(projectId,chapterId,b)
    sql.run('INSERT INTO chapter_repairs(history_id,summary,before_plan,after_plan) VALUES (?,?,?,?)',
      historyId,summary,JSON.stringify(beats.map(contract)),JSON.stringify(repaired))
    sql.run('UPDATE chapters SET updated_at=? WHERE id=?',stamp,chapterId)
    sql.run('UPDATE projects SET updated_at=? WHERE id=?',stamp,projectId)
    return { historyId, summary, detailedOutline, beats: readPlan(projectId,chapterId).beats, mode: proposal ? 'planner' : 'offline' }
  })()
}

// Called inside the chapter history transaction. Restore only the contract
// columns the planner owns. Keep later changes to beat status, POV and casting.
export function restoreRepair(projectId: string, chapterId: string, historyId: string, redoId: string) {
  const log = sql.get<{ before_plan: string; after_plan: string }>('SELECT * FROM chapter_repairs WHERE history_id=?',historyId)
  if (!log) return
  const current = readPlan(projectId,chapterId).beats.map(contract)
  if (JSON.stringify(current) !== log.after_plan) throw stale()
  for (const b of JSON.parse(log.before_plan)) writeContract(projectId,chapterId,b)
  sql.run('INSERT INTO chapter_repairs VALUES (?,?,?,?)',redoId,'撤销提纲修复前的版本',log.after_plan,log.before_plan)
}
