const heading = /^(?:场[1-9]\d*\. (?:内外|内|外) \S(?:.*\S)? (?:[日夜晨昏]|瞬息)|第[零〇一二三四五六七八九十百千万两\d]+场\s+[内外]景\s+\S(?:.*\S)?\s+[日夜])$/
const cue = /^[^△：:（）()【】。！？]+(?:（(?:O\.S\.|V\.O\.)）)?$/
const direction = /^[（(].+[）)]$/
export const internalThought = /心[中里](?:暗自?|默默)?(?:想|道|思忖|默念|盘算|不禁|一惊)|内心深处|心想|暗自?思忖|暗想|内心独白|不禁回忆起|在心里|内心[想道]|心理活动|意识到/
type LineKind = 'heading' | 'action' | 'cue' | 'direction' | 'dialogue' | 'blank' | 'sfx' | 'transition'

// Keep rendering and validation in agreement about where dialogue starts.
export function screenplayLines(text: string) {
  const lines = text.trim().split(/\r?\n/).map(s => s.trim())
  let dialogue = false
  return lines.map((line, index) => {
    const next = lines[index + 1]
    let kind: LineKind
    if (!line) kind = 'blank'
    else if (heading.test(line)) kind = 'heading'
    else if (dialogue) kind = direction.test(line) ? 'direction' : 'dialogue'
    else if (line.startsWith('【音效】')) kind = 'sfx'
    else if (line.startsWith('【转场】')) kind = 'transition'
    else if (cue.test(line) && next && !heading.test(next)) kind = 'cue'
    else kind = 'action'
    dialogue = kind === 'cue' || kind === 'direction'
    return { line, kind }
  })
}

export function screenplayIssues(text: string) {
  const lines = screenplayLines(text)
  const errors = new Set<string>()
  if (lines[0].kind !== 'heading')
    errors.add('以独立场标开场，例如「场1. 外 废弃工厂外 雾 夜」。')
  const content = lines.filter(l => l.kind !== 'blank')
  for (const [i, { line, kind }] of content.entries()) {
    if (/^(?:#|[*]{2}|~~~|\x60{3}|第[\d一二三四五六七八九十百]+章|(?:INT|EXT)\.)/i.test(line)
      || (kind !== 'heading' && /^(?:场\d+[.．\s]|第[零〇一二三四五六七八九十百千万两\d]+场(?:\s|[：:])|[内外]景\s)/.test(line)))
      errors.add('移除 Markdown、章节标题和非标准场标。按「场X. 内/外/内外 地点 [天气] 日/夜/晨/昏/瞬息」独占一行。')
    if (/^[“「『"]/.test(line) || (kind === 'action' && /^[\p{L}\d· ]{1,16}(?:[（(].*?[）)])?\s*[:：]/u.test(line)))
      errors.add('对白不加引号，角色名及可选的（O.S.）或（V.O.）独占一行，可选表演提示另起一行，再换行写对白。')
    if (kind === 'action' && internalThought.test(line))
      errors.add('用当下可见动作与可闻声音表现情绪，删除内心独白。')
    if (kind === 'heading' && (!content[i + 1] || content[i + 1].kind === 'heading'))
      errors.add('每场需有具体动作或对白。')
    if ((kind === 'direction' && content[i + 1]?.kind !== 'dialogue') ||
        (kind === 'action' && (direction.test(line) || /^[^△\s]+[（(].+[）)]$/.test(line))))
      errors.add('表演提示须独占一行，位于角色名和对白之间。')
  }
  return [...errors]
}
