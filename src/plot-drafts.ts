import { streamEvents } from './api'

export interface Direction {
  title: string
  advances: string
  cost: string
  relation: string
  novel: string[]
}

export async function streamDraft(projectId: string, prompt: string, signal: AbortSignal, display: (text: string) => void) {
  let text = ''
  for await (const event of streamEvents<{ type: 'delta' | 'reset' | 'done'; text: string }>(
    `/api/v2/projects/${projectId}/plot-draft-stream`, { prompt }, signal)) {
    signal.throwIfAborted()
    text = event.type === 'delta' ? text + event.text : event.type === 'reset' ? '' : event.text.trim()
    display(text)
  }
  if (!text) throw new Error('未收到完整草案，请换一版。')
  return text
}

export type Suggestion = { text: string; ready: boolean }
export function adoptSuggestion<T extends object>(guide: T, field: keyof T, suggestion?: Suggestion) {
  return suggestion?.ready && suggestion.text.trim() ? { ...guide, [field]: suggestion.text } : guide
}
