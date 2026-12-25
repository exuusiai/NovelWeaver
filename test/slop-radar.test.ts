import { describe, expect, it } from 'vitest'
import { scanSlop, sentenceRange } from '../src/lib/slop-radar'
import { samples } from '../src/lib/tour-samples'

describe('local Chinese prose review', () => {
  it('scores the prototype and returns exact UTF-16 offsets without stateful regex drift', () => {
    const prose = '🗝️' + samples[0].paragraphs.join('\n\n')
    const report = scanSlop(prose)
    expect(report).toEqual(scanSlop(prose))
    expect(report.level).toBe('warn')
    expect(report.findings.map(f => f.snippet)).toEqual(['眼神中闪过一丝复杂', '冷汗顺着脊背滑落'])
    for (const finding of report.findings) {
      expect(prose.slice(finding.start, finding.end)).toBe(finding.snippet)
      expect(finding.suggestion).toBeTruthy()
    }
  })

  it('flags stock constructions, repeated reactions, same-subject runs and forced endings', () => {
    const prose = '不是落雨，而是夜潮。空气仿佛凝固。仿佛做梦一般。嘴角勾起一抹笑意。心头一紧。心头一紧。她跑。她停。她回头。这告诉我们要勇敢。'
    const { level, score, findings } = scanSlop(prose)
    expect(level).toBe('alert')
    expect(score).toBeGreaterThanOrEqual(0)
    expect(findings.map(f => f.label)).toEqual(['否定式排比', '氛围套话', '比喻叠词', '表情套话', '反应重复', '连续同主语短句', '章末说理'])
    expect(scanSlop('这告诉我们要勇敢。她撕了信。').findings).toEqual([])
    expect(scanSlop('不是雨。第二天，而是晴天。').level).toBe('good')
  })

  it('measures cadence and quoted dialogue, including empty drafts', () => {
    expect(scanSlop('  ')).toMatchObject({ score: 100, level: 'good', dialogueRatio: 0, sentenceLengthVariance: 0 })
    expect(scanSlop('“走。”他站起。')).toMatchObject({ sentenceLengthVariance: 1, dialogueRatio: 2 / 6 })
    expect(scanSlop('钟响。人散。夜深。船到。雨落。灯灭。').findings[0].label).toBe('句长过于整齐')
    expect(scanSlop('我站。我走。我回头。她停。').findings).toHaveLength(1)
  })

  it('limits a polish request to the containing sentence', () => {
    const prose = '夜深。🕯空气仿佛凝固，门开了！\n灯灭。'
    const hit = scanSlop(prose).findings[0]
    const range = sentenceRange(prose, hit.start, hit.end)
    expect(range.text).toBe('🕯空气仿佛凝固，门开了！')
    expect(prose.slice(range.start, range.end)).toBe(range.text)
  })
})
