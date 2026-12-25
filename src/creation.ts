import { post } from './api'

export type CreationResult = {
  undoId?: string
  source: 'deepseek-flash' | 'offline'
  entities: string[]
  plotlines: string[]
  beats: string[]
  foreshadowing: string[]
}

export function generate(projectId: string, scope: 'bootstrap' | 'beats', body = {}, signal?: AbortSignal) {
  return post<CreationResult>(`/api/v2/projects/${projectId}/one-click-${scope}`, body, signal)
}

export function creationNotice(result: CreationResult) {
  const { source, entities, beats, foreshadowing, plotlines } = result
  const counts = [entities.length && `${entities.length} 条设定`, plotlines.length && `${plotlines.length} 条故事线`,
    beats.length && `${beats.length} 个节拍`, foreshadowing.length && `${foreshadowing.length} 处伏笔`].filter(Boolean)
  const prefix = source === 'deepseek-flash' ? 'AI 生成完成' : '离线模式，已按你的选择生成可编辑占位内容'
  return `${prefix} · ${counts.join('、') || '已跳过同名设定'}`
}

export function undoAdditions(projectId: string, { undoId, entities, beats }: CreationResult) {
  return post(`/api/v2/projects/${projectId}/one-click-undo`, { undoId, entities, beats })
}
