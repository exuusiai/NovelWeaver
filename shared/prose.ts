type ProseChapter = { title: string; detailed_outline?: string | null; summary?: string | null }
type ProseBeat = { title: string; goal: string; conflict: string; turn: string }

export function beatGoal(beat: ProseBeat) {
  return [beat.goal, beat.conflict, beat.turn].map(value => value?.trim()).filter(Boolean).join('；') || beat.title?.trim()
}

export function chapterGoal(chapter: ProseChapter, beat?: ProseBeat) {
  return (beat && beatGoal(beat)) || chapter.detailed_outline?.trim() || chapter.summary?.trim()
    || `围绕「${chapter.title}」撰写本章正文，承接前文并推进剧情`
}
