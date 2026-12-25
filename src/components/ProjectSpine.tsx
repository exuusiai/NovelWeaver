import { longFormat } from '../../shared/formats'
import { modes } from '../formats'
import type { Project } from '../types'

export function ProjectSpine({ project }: { project: Project }) {
  const words = project.character_count ?? 0
  return <div className="spine-copy">
    <strong>{project.name}</strong>
    <span className="spine-info"><b>{modes[longFormat(project.format_type)].label}</b>
      {words.toLocaleString()} / {project.word_goal.toLocaleString()} 字</span>
    <progress aria-label="作品字数进度" value={words} max={project.word_goal} />
  </div>
}
