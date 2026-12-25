import type { TaskProfile } from './contracts.ts'

// The per-call ceiling also has to accommodate long author guides and the
// candidate during verification. Bound automatic book context separately.
export const planningInputTokens = 8000
export const defaultTaskTokens = 200000

const artifactTools = ['task.context', 'artifact.generate', 'artifact.verify', 'episode.finish']
export const taskProfiles: TaskProfile[] = [
  {
    id: 'planning',
    label: '创作规划',
    version: '1.0.0',
    workflow: 'task.planning',
    modelRole: 'planner',
    contextPolicy: 'author',
    toolAllowlist: artifactTools,
    evaluationSpec: ['intent', 'narrative_structure', 'canon_boundary'],
    contextTokens: 48000,
    outputTokens: 16000,
  },
  {
    id: 'draft.standalone',
    label: '独立创作',
    version: '1.0.0',
    workflow: 'task.standalone',
    modelRole: 'writer',
    contextPolicy: 'minimal',
    toolAllowlist: artifactTools,
    evaluationSpec: ['goal_repair', 'fact_preservation', 'author_intent'],
    contextTokens: 48000,
    outputTokens: 12000,
  },
  {
    id: 'draft.continuation',
    label: '章节续写与分段创作',
    version: '1.0.0',
    workflow: 'task.continuation',
    modelRole: 'writer',
    contextPolicy: 'continuity',
    toolAllowlist: ['task.context', 'draft.plan', ...artifactTools.slice(1)],
    evaluationSpec: ['continuity', 'fact_preservation', 'pov'],
    contextTokens: 48000,
    outputTokens: 12000,
  },
  {
    id: 'revision.local',
    label: '局部改稿',
    version: '1.0.0',
    workflow: 'revision.adaptive',
    modelRole: 'writer',
    contextPolicy: 'continuity',
    toolAllowlist: [
      'task.define',
      'memory.search',
      'setting.select',
      'context.pack',
      'evidence.read',
      'revision.plan',
      'revision.propose',
      'revision.preview',
      'revision.verify',
      'impact.analyze',
      'episode.finish',
    ],
    evaluationSpec: ['goal_repair', 'fact_preservation', 'unsupported_additions', 'pov'],
    contextTokens: 48000,
    outputTokens: 12000,
  },
  {
    id: 'review.consistency',
    label: '一致性审查',
    version: '1.0.0',
    workflow: 'task.review',
    modelRole: 'reviewer',
    contextPolicy: 'author',
    toolAllowlist: ['task.context', 'review.rules', 'impact.analyze', ...artifactTools.slice(1)],
    evaluationSpec: ['evidence_support', 'scope', 'uncertainty'],
    contextTokens: 48000,
    outputTokens: 12000,
  },
  {
    id: 'analysis.structure',
    label: '结构提取',
    version: '1.0.0',
    workflow: 'task.extract',
    modelRole: 'extractor',
    contextPolicy: 'source',
    toolAllowlist: artifactTools,
    evaluationSpec: ['source_alignment', 'coverage', 'state_changes'],
    contextTokens: 48000,
    outputTokens: 12000,
  },
  {
    id: 'project.qa',
    label: '项目问答',
    version: '1.0.0',
    workflow: 'task.qa',
    modelRole: 'answerer',
    contextPolicy: 'question',
    toolAllowlist: artifactTools,
    evaluationSpec: ['evidence_support', 'knowledge_boundary'],
    contextTokens: 48000,
    outputTokens: 12000,
  },
  {
    id: 'analysis.general',
    label: '通用分析',
    version: '1.0.0',
    workflow: 'task.analysis',
    modelRole: 'reviewer',
    contextPolicy: 'author',
    toolAllowlist: artifactTools,
    evaluationSpec: ['evidence_support', 'author_intent'],
    contextTokens: 48000,
    outputTokens: 12000,
  },
]
export function getTaskProfile(id: string, version = '1.0.0') {
  const profile = taskProfiles.find((p) => p.id === id && p.version === version)
  if (!profile) throw new Error(`任务配置版本不可用：${id}@${version}`)
  return profile
}
