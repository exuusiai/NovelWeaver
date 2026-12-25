import { longFormat } from '../../shared/formats'
import { modes } from '../formats'
import type { Project } from '../types'

export function ProjectSpine({ project, compact = false }: { project: Project; compact?: boolean }) {
  const words = project.character_count ?? 0
  const count = `${words.toLocaleString()} / ${project.word_goal.toLocaleString()} 字`
  return <div className="spine-copy">
    {compact ? <span className="spine-info"><span>{project.name}</span>{words.toLocaleString()} 字</span> : <>
      <strong>{project.name}</strong>
      <span className="spine-info"><b>{modes[longFormat(project.format_type)].label}</b>{count}</span>
    </>}
    <progress aria-label="作品字数进度" aria-valuetext={count} value={words} max={project.word_goal} />
  </div>
}
