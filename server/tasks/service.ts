import { sql } from '../core/db.ts'
import { createRegistry } from '../harness/tools.ts'
import { Executor } from '../harness/executor.ts'
import { revisionWorkflow, taskWorkflows } from '../harness/workflows.ts'
import { getRun } from '../harness/store.ts'
import type { TaskInput, Artifact } from './contracts.ts'

export const taskExecutor = new Executor(createRegistry(), [revisionWorkflow, ...taskWorkflows])
export async function previewTaskContext(input: TaskInput) {
  const run = taskExecutor.create({ ...input, operation: input.operation })
  if (run.adaptation?.plan.profileId === 'revision.local') {
    return {
      adaptation: run.adaptation,
      report: {
        included: [],
        trimmed: [],
        diagnostics: ['使用局部改稿任务预览'],
      },
      citations: [],
    }
  }
  const result = await taskExecutor.call(run.id, 'task.context', {}, 'system')
  if (result.status === 'error') throw Object.assign(new Error(result.error?.message || '生成依据加载失败。'), { status: 422 })
  if (result.status === 'pending') throw Object.assign(new Error('原文超出上下文预算或缺少必要证据，请缩小范围后重试。'), { status: 422 })
  const output = result.output as { report?: unknown; evidence?: unknown[] } | undefined
  return {
    adaptation: run.adaptation,
    report: output?.report ?? {
      included: [],
      trimmed: [],
      diagnostics: [result.error?.message],
    },
    citations: output?.evidence ?? [],
  }
}
export async function runGenerationTask(input: TaskInput, signal?: AbortSignal) {
  const created = taskExecutor.create({ ...input, operation: input.operation })
  const cancel = () => taskExecutor.control(created.id, 'cancel')
  signal?.throwIfAborted()
  signal?.addEventListener('abort', cancel, { once: true })
  try { await taskExecutor.resume(created.id) }
  finally { signal?.removeEventListener('abort', cancel) }
  signal?.throwIfAborted()
  const run = getRun(created.id)
  const candidate = run.state.artifact as { candidateId?: string; artifact?: Artifact } | undefined
  const context = run.state.context as
    | {
        text?: string
        evidence?: Array<{
          id: string
          kind: string
          sourceId: string
          chapterId: string | null
          text: string
        }>
        report?: any
      }
    | undefined
  const output = candidate?.artifact
    ? candidate.artifact.text || JSON.stringify(candidate.artifact, null, 2)
    : `本地任务状态为待处理。${run.stopReason === 'needs_input' ? '请补充明确的操作目的或来源范围。' : '当前任务缺少可用语义生成器、证据或输入预算；请查看任务计划与检查结果。'}`
  const verification = run.state.artifactVerification as { status: string; semantic: Array<{ name: string; status: string; detail: string }>; program: Array<{ name: string; status: string; detail: string }> } | undefined
  const ready = Boolean(candidate?.artifact && verification?.status === 'pass' && run.stopReason === 'artifact_ready')
  const last = run.steps.at(-1)
  const failed = verification && [...verification.program, ...verification.semantic].find(check => check.status !== 'pass')
  const message = ready ? undefined
    : run.stopReason === 'needs_input' ? '请补充任务要求或指定视角人物。'
    : run.stopReason === 'budget_exhausted' ? '任务超出输入或生成预算，请缩短原文或拆分任务。'
    : last?.observation.error?.code === 'TIMEOUT' ? '生成或检查超时，请缩小范围后重试。'
    : failed?.name === 'evidence_format_and_version' ? '引用的资料不在本次范围内或版本已变化，请刷新资料后重试。'
    : failed ? `候选未通过检查。首个问题为「${failed.detail}」，请调整要求后重试。`
    : last?.observation.error?.message
      || (last?.tool === 'task.context' ? '原文超过预算或缺少证据，请缩小输入范围。'
        : '未生成可用候选，请在设置中检查模型配置和离线模式后重试。')
  const model = Object.values(run.modelVersions)[0] ?? 'local-rules-v1'
  const generationId = sql.id()
  sql.run(
    'INSERT INTO generations (id,project_id,task_type,input,context_snapshot,output,model,created_at,usage,used) VALUES (?,?,?,?,?,?,?,?,?,?)',
    generationId,
    run.projectId,
    input.task ?? input.operation ?? 'analysis',
    JSON.stringify(input),
    JSON.stringify({
      text: context?.text,
      adaptation: run.adaptation,
      runId: run.id,
    }),
    output,
    model,
    sql.now(),
    JSON.stringify(run.costs),
    -1,
  )
  return {
    generationId,
    runId: run.id,
    output,
    model,
    executionStatus: ready ? ('candidate' as const) : ('pending' as const),
    message,
    verification: run.state.artifactVerification ?? null,
    adaptation: run.adaptation,
    citations: (context?.evidence ?? []).map((e) => ({
      id: e.id,
      sourceType: e.kind,
      sourceId: e.sourceId,
      chapterId: e.chapterId,
      content: e.text,
      summary: e.text.slice(0, 120),
      keywords: '',
      score: 1,
    })),
    contextReport: context?.report ?? {
      tokenBudget: 0,
      estimatedTokens: 0,
      included: [],
      trimmed: [],
      excluded: [],
      truncation: 'none',
      diagnostics: [run.stopReason],
    },
  }
}
