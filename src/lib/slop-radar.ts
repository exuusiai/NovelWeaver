export interface Finding {
  label: string
  snippet: string
  start: number
  end: number
  suggestion: string
}

export interface SlopReport {
  level: 'good' | 'warn' | 'alert'
  score: number
  findings: Finding[]
  sentenceLengthVariance: number
  dialogueRatio: number
}

// Keep pattern spans bounded and offsets in textarea (UTF-16) coordinates.
const rules: [RegExp, string, string][] = [
  [/不是[^，,。！？!?；;\n]{1,24}?[，,]?\s*而是[^，,。！？!?；;\n]{1,24}/g, '否定式排比', '试着直接写出后半句，用动作交代转折。'],
  [/仿佛[^，,。！？!?；;\n]{1,24}?一般/g, '比喻叠词', '保留一个比喻词，或换成眼前的实物。'],
  [/(?:眼神|眼眸|眼底)中?闪过一丝[^，,。！？!?；;\n]{0,6}/g, '情绪套话', '把情绪落在人物看向或避开的东西上。'],
  [/冷汗顺着(?:脊背|后背|额头)滑落|胸口一阵窒息/g, '生理反应套话', '写紧张怎样打断手上正在做的事。'],
  [/空气(?:仿佛|像是|似乎)?凝固/g, '氛围套话', '用突然能听清的细微声响写出沉默。'],
  [/嘴角勾起一抹[^，,。！？!?；;\n]{0,6}/g, '表情套话', '试着让一句答非所问的对白透露态度。'],
]

export function scanSlop(text: string): SlopReport {
  const findings: Finding[] = []
  const add = (start: number, end: number, label: string, suggestion: string) =>
    findings.push({ start, end, snippet: text.slice(start, end), label, suggestion })
  for (const [pattern, label, suggestion] of rules) {
    for (const hit of text.matchAll(pattern)) add(hit.index, hit.index + hit[0].length, label, suggestion)
  }

  const reactions = new Set<string>()
  for (const hit of text.matchAll(/心头一紧|心中一凛|心跳加速|瞳孔(?:猛地|骤然)?收缩|倒吸一口凉气|深吸(?:了)?一口气|不由得一颤|咬紧牙关|攥紧拳头/g)) {
    if (reactions.has(hit[0])) add(hit.index, hit.index + hit[0].length, '反应重复', '保留最有力的一次反应，换个动作表现这一次的变化。')
    reactions.add(hit[0])
  }

  const sentences = [...text.matchAll(/[^。！？!?；;\n]+[。！？!?；;]?[”」』]?/g)].filter(m => m[0].trim())
  let sum = 0, squares = 0, run = 0, subject = ''
  for (const [i, sentence] of sentences.entries()) {
    const words = sentence[0].replace(/[\s\p{P}]/gu, '')
    sum += words.length
    squares += words.length ** 2
    const prefix = words.length <= 12 ? /^(?:[他她它我你]们?|[\p{Script=Han}]{2})/u.exec(words)?.[0] : ''
    if (!prefix || prefix !== subject) {
      subject = prefix || ''
      run = 0
    }
    if (subject && ++run === 3) add(sentences[i - 2].index, sentence.index + sentence[0].length,
      '连续同主语短句', '试着合并动作，省去重复的主语。')
  }
  const last = sentences.at(-1)
  if (last && /这(?:个故事|一切)?告诉我们|由此可见|这就是(?:人生|生活|成长)的(?:真谛|意义)|(?:终于|这才)明白(?:了)?[，,：:]?(?:人生|生活|真正的|只有|无论)/.test(last[0])) {
    add(last.index, last.index + last[0].length, '章末说理', '试着停在最后一个动作或意象上，留给读者判断。')
  }
  const count = sentences.length || 1
  const sentenceLengthVariance = Math.max(0, squares / count - (sum / count) ** 2)
  if (count >= 6 && sentenceLengthVariance < 4) {
    add(sentences[0].index, sentences[2].index + sentences[2][0].length, '句长过于整齐', '在转折处用短句停顿，让其余句子舒展开。')
  }
  // Count quote contents once even with nested dialogue. Stop at the next
  // opening delimiter too, so malformed quote runs cannot cause quadratic scans.
  const compact = text.replace(/\s/g, '')
  let spoken = 0
  for (const quote of compact.matchAll(/“[^“”]*”|「[^「」]*」|『[^『』]*』|"[^"]*"/g)) {
    spoken += quote[0].replace(/[“”「」『』"]/g, '').length
  }
  const dialogueRatio = spoken / (compact.replace(/[“”「」『』"]/g, '').length || 1)
  findings.sort((a, b) => a.start - b.start)
  const score = Math.max(0, 100 - findings.length * 10)
  return { findings, score, level: score === 100 ? 'good' : score >= 80 ? 'warn' : 'alert', sentenceLengthVariance, dialogueRatio }
}

// Include the surrounding sentence so a revision can change grammar around the matched phrase.
export function sentenceRange(text: string, start: number, end: number) {
  const boundary = /[。！？!?；;\n]/
  while (start && !boundary.test(text[start - 1])) start--
  if (!boundary.test(text[end - 1]) && !/[”」』]/.test(text[end - 1])) {
    while (end < text.length && !boundary.test(text[end])) end++
    if (end < text.length && text[end] !== '\n') end++
  }
  return { start, end, text: text.slice(start, end) }
}
