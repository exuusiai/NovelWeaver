import { finalePlan } from '../../shared/planning.ts'
import { chapterDirectives } from '../planning/ending.ts'
import { GameScriptDocumentSchema, ScreenplayDocumentSchema, isScriptFormat } from '../formats/format-renderers.ts'
import { gameScriptIssues } from '../../shared/game-script.ts'
import { chapterSecrets, leakedClauses, matchesProseRevision } from '../core/prose.ts'
import { screenplayIssues } from '../../shared/screenplay.ts'
import { getFormatProfile } from '../formats/formats.ts'
import { z } from 'zod'
import { sql } from '../core/db.ts'
import { estimateTokens } from '../memory/memory.ts'
import { selectSettings, packContext, packPlanningContext, planningLine, type Selection } from '../memory/context-selection.ts'
import { precheckChapter } from '../planning/review.ts'
import {
  chapterEvidence,
  recordEvidence,
  readEvidence,
  recordText,
  type Evidence,
} from '../harness/evidence.ts'
import { contextSchema, checkSchema } from '../harness/schemas.ts'
import { ToolError, type Run, type ToolRegistry, type Check } from '../harness/protocol.ts'
import type { Adapters } from '../harness/adapters.ts'
import { artifactSchema, type Artifact } from './contracts.ts'
import { getTaskProfile, planningInputTokens } from './profiles.ts'

export function artifactContract(kind: string) {
  const schema = artifactSchema.options.find((option) => option.shape.kind.safeParse(kind).success)
  if (!schema) throw new ToolError('INVALID_INPUT', '产物类型不支持。')
  return z.toJSONSchema(schema.extend({ kind: z.literal(kind) }))
}
export function taskOfRun(run: Run) {
  if (!run.adaptation) throw new ToolError('NEEDS_CHECK', '需要先解析任务。')
  return run.adaptation.taskSpec
}
function contextOf(run: Run) {
  return contextSchema.parse(run.state.context)
}
export function registerTaskTools(registry: ToolRegistry, adapters: Adapters) {
  registry.capabilities = () => ({
    ...Object.fromEntries(
      ['planner', 'writer', 'reviewer', 'extractor', 'answerer'].map((role) => {
        const generator = adapters.artifacts?.generators[role as 'writer']
        return [role, Boolean(generator && (generator.available?.() ?? true))]
      }),
    ),
    semantic_checker: Boolean(
      adapters.artifacts?.checker && (adapters.artifacts.checker.available?.() ?? true),
    ),
    revision_generator: adapters.generator.modelVersion !== 'unconfigured',
    revision_checker: (adapters.checker.modelVersion ?? adapters.checker.version) !== 'unconfigured',
  })
  registry.register({
    name: 'task.context',
    version: '1.0.0',
    source: 'server/tasks/tools.ts',
    effect: 'read',
    input: z.object({}),
    output: contextSchema,
    // Local diagnostics, rejected items and evidence locators are not model output.
    estimateOutputTokens: output => estimateTokens(output.text),
    async execute(_input, { run }) {
      const task = taskOfRun(run),
        plan = run.adaptation!.plan
      const planning = plan.profileId === 'planning'
      const includePlans = !planning || task.knowledgeView.audience === 'author'
      let selection: Selection = {
        items: [],
        evidence: [],
        hits: [],
        excluded: [],
        diagnostics: [],
      }
      const range = task.chapterId && (task.operation === 'draft' || task.operation === 'review') ? task.range : undefined
      const excerpt = range && task.chapterId ? chapterEvidence(run.projectId, task.chapterId, range.start, range.end) : undefined
      if (excerpt && typeof run.request.chapterContent === 'string' && excerpt.text !== run.request.chapterContent)
        throw new ToolError('VERSION_CONFLICT', '选区已变化，请重新选择正文。')
      if (
        !planning && plan.contextPolicy !== 'source' &&
        (plan.contextPolicy !== 'minimal' || task.continuityDepth === 'chapter') &&
        !(task.operation === 'draft' && task.continuityDepth === 'independent')
      )
        selection = await selectSettings(run.projectId, [task.goal, excerpt?.text ?? run.request.chapterContent, run.request.chapterOutline].filter(Boolean).join('\n'), task.knowledgeView)
      if (plan.contextPolicy === 'minimal')
        selection.items = selection.items.filter((item) =>
          ['project', 'entity', 'fact', 'relation'].includes(item.kind),
        )
      const chapter = task.chapterId
        ? sql.get<{ content: string; revision: number; prose_revision: number | null }>(
            'SELECT content,revision,prose_revision FROM chapters WHERE id=? AND project_id=?',
            task.chapterId,
            run.projectId,
          )
        : undefined
      if (task.chapterId && !chapter) throw new ToolError('NOT_FOUND', '源章节不存在。')
      if (chapter && task.baseRevision !== chapter.revision &&
          !(task.artifactType === 'draft' && task.baseRevision && matchesProseRevision(chapter, task.baseRevision)))
        throw new ToolError('VERSION_CONFLICT', '任务源稿已改变。')
      const source = planning ? '' : excerpt?.text ??
        (typeof run.request.chapterContent === 'string' ? run.request.chapterContent : (chapter?.content ?? ''))
      // Exact source is mandatory for extraction/review; no silent truncation of source or constraints.
      if (source && (excerpt || plan.contextPolicy !== 'minimal')) {
        const ev = excerpt ?? (source === chapter?.content && task.chapterId
          ? chapterEvidence(run.projectId, task.chapterId, 0, source.length)
          : recordEvidence(run.projectId, 'input', run.id, source, 'author_input_snapshot'))
        selection.evidence.push(ev)
        selection.items.push({
          id: ev.id,
          kind: 'source',
          label: '本次源稿',
          text: `【本次源稿 ${ev.id}】\n${source}`,
          priority: 1000,
          tokens: 0,
          reason: 'required_source',
          evidenceIds: [ev.id],
        })
      }
      const outline =
        run.request.chapterOutline ??
        (task.chapterId
          ? sql.get<{ content: string }>(
              'SELECT content FROM chapter_outlines WHERE chapter_id=?',
              task.chapterId,
            )?.content
          : undefined)
      if (typeof outline === 'string' && outline && includePlans) {
        const explicit = typeof run.request.chapterOutline === 'string'
        const value = explicit ? outline : recordText(run.projectId, 'chapter_outline', task.chapterId!)!
        const ev = recordEvidence(
          run.projectId,
          explicit ? 'outline_input' : 'chapter_outline',
          explicit ? run.id : task.chapterId!,
          value,
          'author_plan',
          explicit ? null : task.chapterId,
        )
        const outlineText = planning ? planningLine(outline, 600) : outline
        selection.evidence.push(planning ? { ...ev, text: outlineText } : ev)
        selection.items.push({
          id: 'author-outline',
          kind: 'author',
          label: '作者计划',
          text: `【作者计划 ${ev.id}，角色不可直接表现知晓】${outlineText}`,
          priority: 950,
          tokens: 0,
          reason: 'explicit_outline',
          evidenceIds: [ev.id],
        })
      }
      if (plan.contextPolicy === 'author' && includePlans) {
        const book = sql.get<{ id: string; content: string }>(
          "SELECT id,content FROM story_outlines WHERE project_id=? AND status='current' ORDER BY version DESC LIMIT 1",
          run.projectId,
        )
        if (book) {
          const ev = recordEvidence(
            run.projectId,
            'book_outline',
            book.id,
            recordText(run.projectId, 'book_outline', book.id)!,
            'author_plan',
          )
          // Keep the complete source version for stale-plan verification.
          const outlineText = planning ? planningLine(book.content, 800) : book.content
          selection.evidence.push(planning ? { ...ev, text: outlineText } : ev)
          selection.items.push({
            id: 'book-outline',
            kind: 'author',
            label: '全书规划',
            text: `【作者计划 ${ev.id}，尚未发生】${outlineText}`,
            priority: 900,
            tokens: 0,
            reason: 'author_plan',
            evidenceIds: [ev.id],
          })
        }
      }
      const overhead = estimateTokens(JSON.stringify(artifactInput(run, ''))) + 256
      // The checker receives the generated artifact alongside the original context.
      // Reserve room for it before adding optional background material.
      const reserve = plan.evaluationSpec.length
        ? Math.min(plan.budget.maxOutputTokens, Math.floor(Math.max(0, plan.budget.contextTokens - overhead) / 2))
        : 0
      const capacity = Math.min(
        plan.budget.contextTokens - overhead - reserve,
        run.budget.maxTokens -
          run.costs.inputTokens -
          run.costs.outputTokens -
          run.budget.maxOutputTokens -
          overhead,
      )
      if (capacity < 1) throw new ToolError('BUDGET_EXHAUSTED', '任务与约束已占满输入预算。')
      // Never shorten author instructions. A long guide may use the larger
      // per-call window, leaving less room for optional background.
      const packed = planning
        ? packPlanningContext(run.projectId, task.knowledgeView, selection,
            Math.min(capacity, Math.max(1024, planningInputTokens - overhead)), task.goal)
        : packContext(selection, capacity)
      run.state.sourceText = source
      run.state.contextOverhead = {
        tokens: overhead,
        source: 'estimated',
        maxInputTokens: plan.budget.contextTokens,
      }
      const sourceMissing = selection.items.some(
        (i) => i.reason === 'required_source' && packed.report.trimmed.some((t) => t.id === i.id),
      )
      return {
        output: packed,
        status: sourceMissing || (task.operation === 'qa' && !packed.evidence.length) ? 'pending' : 'ok',
      }
    },
  })
  registry.register({
    name: 'draft.plan',
    version: '1.0.0',
    source: 'server/tasks/tools.ts',
    effect: 'read',
    input: z.object({}),
    output: z.object({
      segments: z.number(),
      targetLength: z.unknown(),
      reason: z.string(),
    }),
    execute(_i, { run }) {
      return {
        output: {
          segments: run.adaptation!.plan.segmentCount,
          targetLength: taskOfRun(run).targetLength ?? null,
          reason: '按目标产物和单段输出预算分段；每段读取已生成候选，最终统一检查。',
        },
      }
    },
  })
  registry.register({
    name: 'review.rules',
    version: '1.0.0',
    source: 'server/planning/review.ts:precheckChapter',
    effect: 'read',
    input: z.object({}),
    output: z.object({ issues: z.array(z.unknown()) }),
    execute(_i, { run }) {
      const chapterId = taskOfRun(run).chapterId
      return {
        output: { issues: chapterId ? precheckChapter(chapterId) : [] },
      }
    },
  })
  registry.register({
    name: 'artifact.generate',
    version: '1.0.0',
    source: 'server/tasks/tools.ts',
    effect: 'generate',
    input: z.object({}),
    output: z.object({
      candidateId: z.string().nullable(),
      artifact: artifactSchema.nullable(),
      origin: z.string(),
      segmentsCompleted: z.number(),
      segmentsPlanned: z.number(),
    }),
    estimateInputTokens: (_i, run) => estimateTokens(JSON.stringify(artifactInput(run))) + 256,
    async execute(_i, options) {
      const { run } = options,
        task = taskOfRun(run),
        plan = run.adaptation!.plan
      const role = plan.modelRoles[0],
        generator = adapters.artifacts?.generators[role]
      const prior = (run.state.artifactParts as Artifact[] | undefined) ?? []
      if (prior.length >= plan.segmentCount) throw new ToolError('INVALID_INPUT', '本次候选各段已完成。')
      const input = artifactInput(run)
      if (estimateTokens(JSON.stringify(input)) + 256 > plan.budget.contextTokens)
        throw new ToolError('BUDGET_EXHAUSTED', '生成历史与输入超出容量，请调整分段任务。')
      const result = await generator?.generate(input, options)
      if (!result)
        return {
          status: 'pending',
          output: {
            candidateId: null,
            artifact: null,
            origin: 'unconfigured',
            segmentsCompleted: prior.length,
            segmentsPlanned: plan.segmentCount,
          },
        }
      const artifact = artifactSchema.parse(result.value)
      if (artifact.kind !== plan.outputContract)
        throw new ToolError('INVALID_OUTPUT', '产物与当前任务契约不同。')
      const parts = [...prior, artifact]
      const merged =
        artifact.kind === 'draft'
          ? {
              ...artifact,
              text: parts.map((a) => a.text).join('\n\n'),
              evidenceIds: [...new Set(parts.flatMap((a) => a.evidenceIds))],
            }
          : artifact
      run.state.artifactParts = parts
      delete run.state.artifactVerification
      run.modelVersions[role] = generator!.modelVersion
      return {
        output: {
          candidateId: sql.id(),
          artifact: merged,
          origin: generator!.version,
          segmentsCompleted: parts.length,
          segmentsPlanned: plan.segmentCount,
        },
        usage: result.usage,
      }
    },
  })
  registry.register({
    name: 'artifact.verify',
    version: '1.0.0',
    source: 'server/tasks/tools.ts',
    effect: 'generate',
    input: z.object({}),
    output: z.object({
      candidateId: z.string(),
      hints: z.array(z.string()),
      program: z.array(checkSchema),
      semantic: z.array(checkSchema),
      status: z.enum(['pass', 'fail', 'pending']),
    }),
    estimateInputTokens: (_i, run) =>
      estimateTokens(
        JSON.stringify({
          task: taskOfRun(run),
          artifact: (run.state.artifact as { artifact?: Artifact } | undefined)?.artifact,
          context: contextOf(run).text,
          criteria: run.adaptation!.plan.evaluationSpec,
        }),
      ) + 256,
    async execute(_i, options) {
      const { run } = options,
        task = taskOfRun(run),
        plan = run.adaptation!.plan
      const candidate = run.state.artifact as {
        candidateId: string
        artifact: Artifact
        segmentsCompleted: number
        segmentsPlanned: number
      }
      if (!candidate?.artifact) throw new ToolError('NEEDS_CHECK', '尚无任务产物。')
      const artifact = artifactSchema.parse(candidate.artifact),
        ctx = contextOf(run)
      const check = (name: string, pass: boolean, detail: string): Check => ({
        name,
        status: pass ? 'pass' : 'fail',
        detail,
        evidenceIds: [],
      })
      const program = [
        check('output_contract', artifact.kind === task.artifactType, '产物类型与任务匹配'),
        check('segments', candidate.segmentsCompleted === candidate.segmentsPlanned, '分段完整性'),
        check(
          'literal_constraints',
          [
            ...task.preserve,
            ...task.constraints.filter((c) => c.type === 'literal').map((c) => c.text),
          ].every((s) => artifact.text.includes(s)),
          '逐字保留与语义保持分开',
        ),
      ]
      const hints: string[] = []
      if (artifact.kind === 'draft') {
        const format = projectFormat(run)
        if (format === 'screenplay') hints.push(...screenplayIssues(artifact.text))
        if (format === 'game_script') hints.push(...gameScriptIssues(artifact.text))
        const leaks = leakedClauses(artifact.text, chapterSecrets(run.projectId, task.chapterId))
        program.push(check('secret_leak', !leaks.length, '正文不得提前揭示节拍中的秘密'))
      }
      if (task.chapterId) {
        const source = sql.get<{ revision: number; prose_revision: number | null }>(
          'SELECT revision,prose_revision FROM chapters WHERE id=? AND project_id=?', task.chapterId, run.projectId)
        const current = source && task.baseRevision !== undefined && (artifact.kind === 'draft'
          ? matchesProseRevision(source, task.baseRevision) : source.revision === task.baseRevision)
        program.push(check('source_revision', Boolean(current), '检查源稿版本'))
      }
      if (task.targetLength && ['draft', 'continue'].includes(task.operation)) {
        const size =
          task.targetLength.unit === 'tokens'
            ? estimateTokens(artifact.text)
            : Array.from(artifact.text).length
        if (size < task.targetLength.value * 0.7 || size > task.targetLength.value * 1.3)
          hints.push(`正文长度与目标相差较大，当前 ${size}，目标 ${task.targetLength.value}。`)
      }
      const ids = [
        ...artifact.evidenceIds,
        ...(artifact.kind === 'findings'
          ? artifact.findings.flatMap((f) => f.evidenceIds)
          : artifact.kind === 'structure'
            ? artifact.events.flatMap((e) => e.evidenceIds)
            : []),
      ]
      const known = new Set(ctx.evidence.map((e) => e.id))
      let valid = ids.every((id) => known.has(id))
      try {
        // The digest groups many chapter summaries into a single volume item.
        // Recheck the visible digest without attaching hundreds of full records.
        if (plan.profileId === 'planning') {
          const plans = [...ctx.report.included, ...ctx.report.trimmed].filter(item => item.kind === 'author')
          const current = packPlanningContext(run.projectId, task.knowledgeView, {
            items: plans, evidence: ctx.evidence, hits: [], excluded: [], diagnostics: [],
          }, ctx.report.tokenBudget, task.goal)
          valid &&= current.text === ctx.text
        }
        // Creative drafts may use no citations. Validate the IDs they actually
        // claim, without imposing freshness checks on unrelated retrieval hits.
        for (const evidence of ctx.evidence)
          if (artifact.kind !== 'draft' || ids.includes(evidence.id)) readEvidence(run.projectId, evidence.id)
      } catch {
        valid = false
      }
      program.push(check('evidence_format_and_version', valid, '只校验证据存在、提供范围与版本'))
      if (artifact.kind === 'findings')
        program.push(
          check(
            'finding_location',
            artifact.findings.every(
              (f) =>
                !f.location ||
                (f.location.start < f.location.end &&
                  f.location.end <= String(run.state.sourceText ?? '').length),
            ),
            '问题位置位于当前源稿',
          ),
        )
      if (['answer', 'analysis'].includes(artifact.kind))
        program.push(check('evidence_required', artifact.evidenceIds.length > 0, '事实型回答需要证据'))
      if (artifact.kind === 'structure') {
        const source = String(run.state.sourceText ?? '')
        let end = 0
        const aligned =
          artifact.scenes.every((s) => {
            const ok = s.start === end && s.end > s.start && s.end <= source.length
            end = s.end
            return ok
          }) && end === source.length
        program.push(
          check(
            'source_alignment',
            aligned &&
              new Set(artifact.scenes.map((s) => s.id)).size === artifact.scenes.length &&
              artifact.events.every((e) => artifact.scenes.some((s) => s.id === e.sceneId)),
            '场景覆盖完整原文，事件绑定现存场景',
          ),
        )
      }
      const criteria = [
        ...plan.evaluationSpec,
        ...task.constraints.filter((c) => c.type !== 'literal').map((c) => `constraint:${c.id}`),
      ]
      const result = program.every((c) => c.status === 'pass')
        ? await adapters.artifacts?.checker?.verify({ task, artifact, context: ctx.text, criteria }, options)
        : undefined
      const semantic: Check[] = criteria.map((name) => {
        const found = result?.value.filter((c) => c.name === name)
        return found?.length === 1 && found[0].evidenceIds.every((id) => known.has(id))
          ? found[0]
          : {
              name,
              status: 'pending',
              detail: '缺少独立语义判断或有效证据引用。',
              evidenceIds: [],
            }
      })
      const checks = [...program, ...semantic.filter(c => {
        // Keep explicit constraints and source checks binding. Editorial feedback
        // (including missing citations in fiction) belongs alongside the draft.
        if (artifact.kind !== 'draft' || !result || c.name.startsWith('constraint:')) return true
        if (c.status !== 'pass') hints.push(c.detail)
        return false
      })]
      return {
        output: {
          candidateId: candidate.candidateId,
          hints: [...new Set(hints)],
          program,
          semantic,
          status: checks.some((c) => c.status === 'fail')
            ? 'fail'
            : checks.some((c) => c.status === 'pending')
              ? 'pending'
              : 'pass',
        },
        usage: result?.usage,
      }
    },
  })
  registry.register({
    name: 'episode.finish',
    version: '1.0.0',
    source: 'server/tasks/tools.ts',
    effect: 'read',
    input: z.object({
      candidateId: z.string().optional(),
      reason: z.string().default('candidate_ready'),
    }),
    output: z.object({
      status: z.string(),
      candidateId: z.string().nullable(),
      verificationStatus: z.string(),
    }),
    execute(input, { run }) {
      const revision = run.adaptation?.plan.profileId === 'revision.local'
      const candidate = revision
        ? (run.state.proposal as { candidate?: { id: string } })?.candidate
        : (run.state.artifact as { candidateId?: string })
      const id =
        candidate &&
        ('id' in candidate ? candidate.id : 'candidateId' in candidate ? candidate.candidateId : undefined)
      const verification = (revision ? run.state.verification : run.state.artifactVerification) as
        | { candidateId: string; status: string }
        | undefined
      if (
        !id ||
        (input.candidateId && input.candidateId !== id) ||
        verification?.candidateId !== id ||
        verification.status === 'fail'
      )
        throw new ToolError('VERIFICATION_FAILED', '需要对当前候选完成检查后结束。')
      run.status = revision || verification.status !== 'pass' ? 'paused' : 'completed'
      run.stopReason = revision
        ? 'awaiting_author'
        : verification.status === 'pass'
          ? 'artifact_ready'
          : 'needs_check'
      return {
        output: {
          status: run.stopReason,
          candidateId: id,
          verificationStatus: verification.status,
        },
      }
    },
  })
}
function projectFormat(run: Run) {
  return sql.get<{ format_type: string }>('SELECT format_type FROM projects WHERE id=?', run.projectId)?.format_type
}

function writingContract(run: Run, kind: string) {
  const task = taskOfRun(run)
  if (kind === 'outline') return { outputSchema: artifactContract(kind), writerDirectives: [finalePlan] }
  if (kind === 'chapter_outline') return { outputSchema: artifactContract(kind),
    writerDirectives: chapterDirectives(run.projectId, task.chapterId, task.knowledgeView.audience === 'author') }
  if (kind !== 'draft') return { outputSchema: artifactContract(kind) }
  const format = projectFormat(run)
  // A dialogue fragment must stay a fragment, even inside a structured script.
  if (taskOfRun(run).targetScope === 'selection') return {
    writerDirectives: ['只改写本次源稿，保留原有分行与体裁，不补全整场或整个任务。',
      ...chapterSecrets(run.projectId, taskOfRun(run).chapterId).map(secret => '不可直接透露的秘密：' + secret)],
    outputSchema: artifactContract(kind),
  }
  return {
    scriptFormat: isScriptFormat(format) ? format : undefined,
    writerDirectives: [
      ...getFormatProfile(format).writerDirectives,
      ...chapterDirectives(run.projectId, task.chapterId, task.fieldSources.knowledgeView !== 'user' || task.knowledgeView.audience === 'author'),
      ...(run.adaptation!.plan.segmentCount > 1 ? ['分段写作时只在最后一段完成本章收束。'] : []),
      ...chapterSecrets(run.projectId, taskOfRun(run).chapterId).map(secret => '不可直接透露的秘密：' + secret),
    ],
    outputSchema: format === 'screenplay' ? z.toJSONSchema(ScreenplayDocumentSchema)
      : format === 'game_script' ? z.toJSONSchema(GameScriptDocumentSchema) : artifactContract(kind),
  }
}

function artifactInput(run: Run, context = contextOf(run).text) {
  const task = taskOfRun(run),
    plan = run.adaptation!.plan
  const parts = (run.state.artifactParts as Artifact[] | undefined) ?? []
  return {
    task,
    role: getTaskProfile(plan.profileId, plan.profileVersion).modelRole,
    context,
    previous: parts.map((p) => p.text).join('\n\n'),
    segment: parts.length + 1,
    segments: plan.segmentCount,
    ...writingContract(run, task.artifactType),
    diagnostics: {
      rules: run.state['review.rules'],
      impact: run.state['impact.analyze'],
    },
  }
}
