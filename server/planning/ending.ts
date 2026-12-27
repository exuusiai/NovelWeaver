import { chapterArcRoles, type ChapterArcRole } from '../../shared/planning.ts'
import { sql } from '../core/db.ts'
import { chapterSecrets } from '../core/prose.ts'
import { writerFilter } from '../super-agent/projection.ts'

export function roleForChapter(projectId: string, chapterId?: string) {
  if (!chapterId) return undefined
  const volumes = sql.all<{ id: string; order_index: number }>('SELECT id,order_index FROM volumes WHERE project_id=?', projectId)
  const chapters = sql.all<{ id: string; position: number; volume_id: string | null }>(
    `SELECT c.id,c.position,b.volume_id FROM chapters c LEFT JOIN chapter_volume_bindings b ON b.chapter_id=c.id
      WHERE c.project_id=?`, projectId)
  return chapterArcRoles(volumes, chapters).get(chapterId)
}

export function unpaidClues(projectId: string) {
  return sql.all<{ id: string; title: string; notes: string; stage: string; author_truth: string; payoff_chapter_id: string | null }>(
    `SELECT f.id,f.title,f.notes,f.payoff_chapter_id,COALESCE(m.stage,'idea') stage,trim(COALESCE(m.author_truth,'')) author_truth
     FROM foreshadowing f LEFT JOIN foreshadowing_meta m ON m.foreshadowing_id=f.id
     WHERE f.project_id=? AND f.status NOT IN ('resolved','paid_off','closed','abandoned','deprecated')
     AND COALESCE(m.stage,'') NOT IN ('paid_off','retro_verified','resolved','已回收','回收','正式回收','公平回溯')
     ORDER BY f.created_at,f.id`, projectId)
}

export const endingRole = (role?: ChapterArcRole) => role === 'finale' || role === 'climax'
export function endingContract(role?: ChapterArcRole) {
  if (role === 'volume_finale') return '【卷末高潮收束】兑现本卷承诺，交代阶段结果，保留全书主线的后续空间。'
  if (!endingRole(role)) return ''
  return `【全书大结局 / 终章写作契约】
优先于通用的留章末悬念、埋新钩子规则。遵守作者明确保密的事项。回应开篇命题和主题，让主要角色用选择完成弧光，逐项兑现核心伏笔。
${role === 'finale'
    ? '本章是全书最后一章。彻底解决核心冲突，回收所有剩余核心伏笔，交代主要角色的命运与情感归宿。以一个具体场景呼应开篇，留下落幕余韵。禁止断章、悬念式结尾、续集钩子或引入新的未解谜团。'
    : '本章是全书总高潮。让核心冲突走向不可逆的决断，兑现已到时机的伏笔，给终章留出命运交代和情感收束的空间，禁止另开新谜团。'}`
}

export function payoffList(clues: ReturnType<typeof unpaidClues>, role: ChapterArcRole | undefined, chapterId?: string) {
  if (!endingRole(role) || !clues.length) return ''
  return '【尚待回收的伏笔 · 通过行动和后果兑现，避免重复已在正文交代的答案】\n' +
    clues.map(c => {
      const deferred = role === 'climax' && c.payoff_chapter_id && c.payoff_chapter_id !== chapterId
      return '- ' + c.title + ' · ' + (deferred ? '按指定章节揭示' : (c.author_truth || c.notes).slice(0, 300))
    }).join('\n')
}

export function chapterDirectives(projectId: string, chapterId?: string, includeAnswers = true) {
  const role = roleForChapter(projectId, chapterId)
  const directives = [endingContract(role)]
  if (endingRole(role) && includeAnswers) {
    const filter = writerFilter(chapterSecrets(projectId, chapterId))
    const premise = sql.get<{ premise: string }>('SELECT premise FROM projects WHERE id=?', projectId)?.premise
    if (premise) directives.push(filter('开篇命题：' + premise))
    directives.push(filter(payoffList(unpaidClues(projectId), role, chapterId)))
  }
  return directives.filter(Boolean)
}
