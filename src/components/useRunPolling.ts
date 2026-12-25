import { useEffect } from 'react'
import { api } from '../api'
import type { Run } from '../../server/harness/protocol'

export function useRunPolling(
  group: 'tasks' | 'harness',
  run: Run | null,
  setRun: (run: Run | null) => void,
  setError: (message: string) => void,
) {
  useEffect(() => {
    if (!run || (run.status !== 'running' && run.stopReason !== 'created')) return
    let active = true
    const timer = window.setTimeout(async () => {
      try {
        const next = await api<Run>(`/api/${group}/runs/${run.id}`)
        if (!active) return
        const waiting = next.status === 'running' || next.stopReason === 'created'
        if (waiting && Date.now() - Date.parse(next.updatedAt) > next.budget.timeoutMs + 60000)
          throw new Error('任务长时间未更新，请检查服务后重试。')
        setRun(next)
      } catch (error) {
        if (active) { setError((error as Error).message); setRun(null) }
      }
    }, 800)
    return () => { active = false; window.clearTimeout(timer) }
  }, [group, run, setRun, setError])
}
