import { screenplayIssues } from '../../shared/screenplay.ts'
import { gameScriptIssues } from '../../shared/game-script.ts'
import type { ScriptFormat } from '../formats/format-renderers.ts'
import type { ReaderComparisonResult, ReaderState } from '../../shared/writer-reader.ts'

export function collectLocks(prose: string, previous: string[], required: string[], reader?: ReaderState, comparison?: ReaderComparisonResult) {
  const observed = [...(reader?.highlightedQuotes ?? []), ...(reader?.rememberedClues ?? []), ...(comparison?.lockedClues ?? [])]
  return [...new Set([...previous, ...required, ...observed.filter(phrase => prose.includes(phrase))].filter(s => s.trim()))]
}

// Preserve whitespace outside each replacement, including CRLF and paragraph
// indentation. IDs are 1-based and local to a single patch round.
function sentences(text: string) {
  const result: { start: number; text: string }[] = []
  for (const m of text.matchAll(/[^。！？!?\r\n]+?(?:[。！？!?]+[”’」』"']*|\.(?=\s|$)|(?=[\r\n]|$))|[。！？!?]+/gu)) {
    const value = m[0].trim()
    if (value) result.push({ start: m.index! + m[0].indexOf(value), text: value })
  }
  return result
}

export function planPatch(prose: string, flags: string[], locks: string[], guidance: string, script?: ScriptFormat, leak = false) {
  const parts = sentences(prose)
  const targets = new Set<number>()
  for (const flag of flags.filter(Boolean)) {
    let offset = prose.indexOf(flag)
    while (offset !== -1) {
      parts.forEach(({ start, text }, i) => {
        if (start < offset + flag.length && start + text.length > offset) targets.add(i + 1)
      })
      offset = prose.indexOf(flag, offset + flag.length)
    }
  }
  // Legacy verdicts have no source spans. Choose one local insertion point.
  if (!targets.size) {
    const index = parts.findIndex(p => locks.some(lock => p.text.includes(lock)))
    targets.add(index === -1 ? parts.length : index + 1)
  }
  const ids = [...targets].sort((a, b) => a - b)
  const prompt = [
    '【ConWriter 逐句定向修补】仅修改标记句，其余句子、段落、标点和换行逐字保留。每个锁定短语原样保留，尚缺的线索可在标记句补入。',
    '锁定线索词：' + (locks.join('、') || '无'),
    '可修改的句子编号：' + ids.join('、'),
    '修补要求：' + guidance,
    '上一版（仅作定位）：',
    ...parts.map((part, i) => '[' + (i + 1) + '] ' + part.text),
    script ? '按剧本 JSON 契约返回原结构，仅更新标记句。'
      : '只返回 JSON {"patches":[{"id":句子编号,"text":"替换后的一句正文"}]}。不要返回整篇。',
  ].join('\n')

  function apply(output: string) {
    const replacements = new Map<number, string>()
    if (!script && /^\s*(?:```|\{)/.test(output)) {
      try {
        const parsed = JSON.parse(output.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, ''))
        for (const patch of parsed.patches) {
          if (targets.has(patch.id) && typeof patch.text === 'string') replacements.set(patch.id, patch.text.trim())
        }
      } catch { replacements.clear() }
    } else {
      // Structured scripts and legacy Writer adapters return a full scene.
      // Never accept unrelated edits, even if a model ignored the prompt.
      const proposed = sentences(output)
      if (proposed.length === parts.length) {
        for (const id of ids) replacements.set(id, proposed[id - 1].text)
      } else if (!script && ids.length === 1 && proposed.length === 1) {
        replacements.set(ids[0], proposed[0].text)
      }
    }
    let patched = prose
    const changed: number[] = []
    for (const id of [...ids].reverse()) {
      let value = replacements.get(id)
      const part = parts[id - 1]
      if (!value || /[\r\n]/.test(value) || sentences(value).length !== 1 || value === part.text) continue
      const localLocks = locks.filter(lock => part.text.includes(lock))
      if (localLocks.some(lock => !value!.includes(lock))) {
        // A legacy full-scene rewrite may paraphrase a locked opening.
        // For an explanatory leak after a comma, keep just the intact
        // opening clause if that alone resolves the leak and retains all locks.
        const comma = part.text.search(/[，,]/)
        const opening = part.text.slice(0, comma)
        if (!leak || script || comma < 1 || !part.text.endsWith('。') ||
          flags.some(flag => opening.includes(flag)) || localLocks.some(lock => !opening.includes(lock))) continue
        value = opening + '。'
      }
      patched = patched.slice(0, part.start) + value + patched.slice(part.start + part.text.length)
      changed.unshift(id)
    }
    if (locks.some(lock => prose.includes(lock) && !patched.includes(lock))) return { prose, changed: [] }
    // A valid regenerated script can become invalid when only part of its
    // dialogue or choice tree is spliced back into the previous version.
    if (script && (script === 'screenplay' ? screenplayIssues(patched) : gameScriptIssues(patched)).length)
      return { prose, changed: [] }
    return { prose: patched, changed }
  }
  return { prompt, targets: ids, apply }
}
