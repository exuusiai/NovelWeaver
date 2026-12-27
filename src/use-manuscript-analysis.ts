import { analysisPath, useJobActivity } from './activity-context'
import { useEffect, useRef, useState } from 'react'
import { userMessage, api, post } from './api'
import type { AnalysisJob } from './types'

// Keep following the durable job until completion, pause or failure.
export function useManuscriptAnalysis(projectId: string, refresh: () => Promise<void>, incremental = false) {
  const [analyzing, setAnalyzing] = useState(false)
  const [tracking, setTracking] = useState(false)
  useJobActivity(analyzing)
  useJobActivity(tracking, analysisPath)
  const [analysisNotice, setAnalysisNotice] = useState('')
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [projectId])

  const analyzeManuscript = async (importJobId?: string) => {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    setAnalyzing(true)
    setAnalysisNotice('')
    try {
      const start = importJobId ? await api<AnalysisJob>(`/api/analysis/jobs/${importJobId}`, { signal })
        : await post<AnalysisJob | { upToDate: true; message: string }>(`/api/projects/${projectId}/analysis/jobs`,
          { incremental, replaceCandidates: !incremental }, signal)
      if ('upToDate' in start) { setAnalysisNotice(start.message); await refresh(); return }
      let job = start
      setTracking(true)
      while (job.status === 'queued' || job.status === 'running') {
        setAnalysisNotice(`${job.message}（${job.progress}%）`)
        await new Promise(resolve => window.setTimeout(resolve, 1400))
        if (signal.aborted) return
        job = await api<AnalysisJob>(`/api/analysis/jobs/${job.id}`, { signal })
      }
      if (job.status === 'completed' || job.status === 'partial') await refresh()
      if (job.status === 'completed') {
        const { entities, relations, plotlines, events } = job.result
        if (incremental) {
          setAnalysisNotice(job.result.totalChapters
            ? `已读取 ${job.result.totalChapters} 章最新正文，更新 ${job.result.updatedEntities} 个候选实体、${job.result.facts} 条事实。` : job.message)
        } else setAnalysisNotice(`同步完成：${entities} 个候选节点、${relations} 条关系、${plotlines} 条剧情线、${events} 个事件。`)
      } else {
        setAnalysisNotice(`${job.error ? userMessage(job.error) : job.message}。请前往「分析与审查」查看。`)
      }
    } catch (error) {
      if (!signal.aborted) setAnalysisNotice(`${(error as Error).message} 请前往「分析与审查」查看任务状态。`)
    } finally {
      active.current = null
      if (!signal.aborted) { setAnalyzing(false); setTracking(false) }
    }
  }
  return { analyzing, analysisNotice, analyzeManuscript: () => analyzeManuscript(), followImport: analyzeManuscript }
}
