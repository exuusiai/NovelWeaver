import { planningPolicy } from '../../shared/planning.ts'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../server/core/ai.ts', () => ({ structuredCompletion: vi.fn() }))

import { structuredCompletion } from '../../server/core/ai.ts'
import { chapterOutlineMarkdown, decomposeOutline, splitBook, splitVolume } from '../../server/planning/planner.ts'

const completion = vi.mocked(structuredCompletion)

describe('outline decomposition', () => {
  beforeEach(() => { completion.mockReset() })

  it('builds plotlines and chapter outlines from two structured calls', async () => {
    completion
      .mockResolvedValueOnce(JSON.stringify({ plotlines: [{ name: '接力线', type: 'framework', summary: '后果跨时代传递', events: [] }],
        volumes: [{ title: '第一卷', summary: '发现秘密' }] }))
      .mockResolvedValueOnce(JSON.stringify({ chapters: [{ title: '旧城来信', summary: '第一位发现者留下线索', pov: '', targetWords: 3000, purpose: '建立谜题', entryState: '城市平静', scenes: [{ title: '来信', objective: '确认来源', obstacle: '地址不存在', information: '信来自未来', turn: '收信人已死亡' }], exitState: '秘密开始传递', continuity: ['信件不可损毁'], plotlineNames: ['接力线'] }] }))

    const result = await decomposeOutline({ projectName: '测试', premise: '跨时代群像', outline: '# 大纲' })

    expect(completion).toHaveBeenCalledTimes(2)
    expect(result.plotlines[0].name).toBe('接力线')
    expect(result.volumes[0].chapters[0].scenes).toHaveLength(1)
  })

  it('renders editable markdown for the writing studio', () => {
    const markdown = chapterOutlineMarkdown({ title: '旧城来信', summary: '', pov: '', targetWords: 3000, purpose: '建立谜题', entryState: '城市平静', scenes: [{ title: '来信', objective: '确认来源', obstacle: '地址不存在', information: '信来自未来', turn: '收信人已死亡' }], exitState: '秘密开始传递', continuity: ['信件不可损毁'], plotlineNames: ['接力线'] })
    expect(markdown).toContain('## 场景序列')
    expect(markdown).toContain('信件不可损毁')
    expect(markdown).toContain('接力线')
  })
})

describe('whole book planning', () => {
  const input = { projectName: '三卷', premise: '潮汐', outline: '# 第一卷\n## 第二卷\n第三卷', lines: ['海潮'] }
  beforeEach(() => { completion.mockReset() })

  it.each([0, 1])('orders volumes by index base %i and handles flat per-volume chapter lists', async base => {
    const volumes = [2, 0, 1].map(i => ({ volumeIndex: i + base, title: '潮' + i, summary: '海潮' + i }))
    completion.mockResolvedValueOnce(JSON.stringify({ volumes }))
    for (const i of [0, 1, 2]) {
      completion.mockResolvedValueOnce(JSON.stringify({ chapters: ['甲', '乙'].map(name => ({
        volumeIndex: i + base, volumeTitle: '潮' + i, chapterTitle: name, summary: '海潮' + i, targetWords: '2400',
      })) }))
    }
    const plan = await decomposeOutline(input)
    expect(completion).toHaveBeenCalledTimes(4)
    expect(plan.plotlines).toEqual([])
    expect(plan.volumes.map(v => v.title)).toEqual(['潮0', '潮1', '潮2'])
    for (const [i, volume] of plan.volumes.entries()) {
      expect(volume.chapters.map(c => c.title)).toEqual(['甲', '乙'])
      expect(chapterOutlineMarkdown(volume.chapters[0])).toContain('海潮' + i)
      expect(volume.chapters[0].targetWords).toBe(2400)
    }
  })

  it('retries incomplete JSON and expands each volume from nested or flat output', async () => {
    const volumes = ['起', '承', '合'].map(title => ({ title, summary: title + '的细纲' }))
    completion.mockResolvedValueOnce('{"volumes":[{"title":"起","summary":"开始"}')
      .mockResolvedValueOnce(JSON.stringify({ volumes }))
    for (const [index, v] of volumes.entries()) {
      const chapters = [{ title: v.title + '章', scenes: ['潮涨', '潮落'] }]
      completion.mockResolvedValueOnce(JSON.stringify(index === 1 ? { chapters } : { volumes: [{ ...v, chapters }] }))
    }
    const plan = await decomposeOutline(input)
    expect(plan.volumes.map(v => v.chapters[0].title)).toEqual(['起章', '承章', '合章'])
    expect(completion).toHaveBeenCalledTimes(5)
    expect(completion.mock.calls[1][1]).toContain('未闭合')
    expect(completion.mock.calls[0][2]?.maxTokens).toBeLessThan(16000)
    for (const call of completion.mock.calls.slice(2)) expect(call[2]?.maxTokens).toBeGreaterThanOrEqual(16000)
  })

  it('rejects a valid but incomplete first-volume-only answer after a retry', async () => {
    completion.mockResolvedValue(JSON.stringify({ volumes: [{ title: '第一卷 第一部', summary: '开场' }] }))
    await expect(decomposeOutline(input)).rejects.toThrow('遗漏')
    expect(completion).toHaveBeenCalledTimes(2)
  })
})

describe('resilient chapter windows', () => {
  const batch = (first: number, size: number) => JSON.stringify({ chapters: Array.from({ length: size }, (_, i) =>
    ({ title: '封信' + (first + i), goal: '调查' + (first + i), scenes: ['收到信件'], exitState: '读完' + (first + i) })) })
  const split = (chapterCount = 10) => splitVolume({ name: '信', format: 'novel', premise: '', outline: '', lines: [] },
    { title: '信件', summary: '拆开信封', chapterCount }, [], [])
  beforeEach(() => { completion.mockReset() })

  it('keeps seven chapters and requests only the remaining three with continuity', async () => {
    completion.mockResolvedValueOnce(batch(1, 7)).mockResolvedValueOnce(batch(8, 3))
    const { chapters } = await split()
    expect(completion).toHaveBeenCalledTimes(2)
    expect(completion.mock.calls[1][1]).toContain('第 8 至第 10 章')
    expect(completion.mock.calls[1][1]).toContain('"previousExit":"读完7"')
    expect(chapters.map(c => c.title)).toEqual(Array.from({ length: 10 }, (_, i) => '封信' + (i + 1)))
  })
  it('trims twelve chapters to ten', async () => {
    completion.mockResolvedValueOnce(batch(1, 12))
    const { chapters } = await split()
    expect(chapters).toHaveLength(10)
    expect(chapters[9]).toMatchObject({ title: '封信10', purpose: '调查10' })
    expect(completion).toHaveBeenCalledTimes(1)
  })
  it('limits short batches to two continuations', async () => {
    completion.mockResolvedValueOnce(batch(1, 7)).mockResolvedValueOnce(batch(8, 1)).mockResolvedValueOnce(batch(9, 1))
    await expect(split()).rejects.toThrow('第 10 至第 10 章')
    expect(completion).toHaveBeenCalledTimes(3)
  })
  it('shrinks truncated windows and retains each partial answer', async () => {
    completion.mockRejectedValueOnce(Object.assign(new Error('输出截断'), { code: 'MODEL_OUTPUT_TRUNCATED' }))
      .mockResolvedValueOnce(batch(1, 5)).mockResolvedValueOnce(batch(6, 2)).mockResolvedValueOnce(batch(8, 3))
      .mockResolvedValueOnce(batch(11, 2))
    const plan = await split(12)
    expect(completion.mock.calls[3][1]).toContain('第 8 至第 10 章')
    expect(plan.chapters.map(c => c.title)).toEqual(Array.from({ length: 12 }, (_, i) => '封信' + (i + 1)))
  })
  it('splits 48 chapters in five consecutive windows', async () => {
    for (const start of [1, 11, 21, 31, 41]) completion.mockResolvedValueOnce(batch(start, 10))
    const plan = await split(48)
    expect(completion.mock.calls[4][1]).toContain('第 41 至第 48 章')
    expect(plan.chapters.map(c => c.title)).toEqual(Array.from({ length: 48 }, (_, i) => '封信' + (i + 1)))
  })
})

describe('countdown outline regression', () => {
  const outline = `- 卷1末：剩余70天
- 卷2末：剩余45天
- 卷3末：剩余20天
- 卷4-3：最后10天
**第一卷：断裂的链**
发现断链
**第二卷：第七份证词**
重读笔录
**第三卷：沉默的代价**
付出代价
**第四卷：合法的真相**
揭开真相`
  const input = { name: '倒计时', format: 'novel', premise: '', outline, lines: [] }
  const titles = ['第一卷：断裂的链', '第二卷：第七份证词', '第三卷：沉默的代价', '第四卷：合法的真相']
  const volumes = titles.map((title, i) => ({ title, summary: '本卷目标' + i }))
  beforeEach(() => { completion.mockReset() })

  it('extracts exactly the four real headings and accepts clean titles without retry or chapter leakage', async () => {
    completion.mockResolvedValueOnce(JSON.stringify({ volumes: volumes.map(v => ({ ...v, chapters: [{ title: '误附章节' }] })) }))
    const book = await splitBook(input)
    expect(completion).toHaveBeenCalledTimes(1)
    expect(completion.mock.calls[0][1]).toContain('原文卷标：' + titles.join('、') + '。')
    expect(completion.mock.calls[0][1]).not.toContain('"chapters"')
    expect(book.volumes.map(v => v.title)).toEqual(titles)
    for (const volume of book.volumes) expect(volume).not.toHaveProperty('chapters')
  })

  it('ignores bullets, mid-sentence references and countdowns even with distinct numbers', async () => {
    const notes = ['- 卷5：注释','* 第六卷：提醒','+ 卷7：例子','到卷8末收束','卷9中：插曲','卷10末：倒计时','卷11-3：尾声']
    const headings = ['## __第一部：断裂的链__', '第2幕 第七份证词', '卷三：沉默的代价', '**第四篇：合法的真相**']
    completion.mockResolvedValueOnce(JSON.stringify({ volumes }))
    const book = await splitBook({ ...input, outline: [...notes, ...headings].join('\r\n') })
    expect(book.volumes).toHaveLength(4)
    expect(completion).toHaveBeenCalledTimes(1)
  })

  it('aligns reordered, differently formatted names and uses two concurrent calls per pair in source order', async () => {
    const variants = ['第一卷 断裂的链', '卷二：第七份证词', '沉默的代价', '# __第4卷: 合法的真相__']
    const excerpts = ['发现断链', '重读笔录', '付出代价', '揭开真相']
    let active = 0, peak = 0
    completion.mockResolvedValueOnce(JSON.stringify({
      plotlines: ['证据链'], volumes: variants.map((title, i) => ({
        ...volumes[i], title, chapters: [{ title: '首轮误附', scenes: ['忽略'] }],
      })).reverse(),
    })).mockImplementation(async (_, prompt) => {
      const i = excerpts.findIndex(text => prompt.includes(text))
      expect(i).toBeGreaterThanOrEqual(0)
      expect(excerpts.filter(text => prompt.includes(text))).toHaveLength(1)
      expect(prompt).toContain('本卷目标' + i)
      expect(prompt).toContain('证据链')
      expect(prompt).not.toContain('剩余70天')
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setTimeout(resolve, i % 2 ? 0 : 10))
      active--
      return JSON.stringify({ chapters: [{ volumeTitle: titles[i], title: '调查' + i, scenes: [excerpts[i]] }] })
    })
    const plan = await decomposeOutline({ projectName: input.name, premise: '', outline })
    expect(completion).toHaveBeenCalledTimes(5)
    expect(peak).toBe(2)
    expect(plan.volumes.map(v => v.chapters[0].title)).toEqual(['调查0', '调查1', '调查2', '调查3'])
  })

  it('matches bare volume numbers and repeated core titles by number before using title text', async () => {
    const outline = '### **第十一卷：重逢**\n旧城\n__第十二卷：重逢__\n新港\n卷十三：终章'
    completion.mockResolvedValueOnce(JSON.stringify({ volumes: [
      { title: '卷12：重逢', summary: '新港' }, { title: '第11卷 重逢', summary: '旧城' }, { title: '卷13', summary: '终章' },
    ] }))
    const book = await splitBook({ ...input, outline })
    expect(book.volumes.map(v => v.summary)).toEqual(['旧城', '新港', '终章'])
    expect(completion).toHaveBeenCalledTimes(1)
  })

  it('reports only a genuinely missing volume even when the returned count is correct', async () => {
    completion.mockResolvedValue(JSON.stringify({ volumes: [...volumes.slice(0, 3), { title: '第五卷：外传', summary: '番外' }] }))
    await expect(splitBook(input)).rejects.toThrow('遗漏大纲中的分卷：第四卷：合法的真相')
    expect(completion).toHaveBeenCalledTimes(2)
  })
})

it('plans the million-character budget in focused, consecutive batches with exact per-project constraints', async () => {
  const policy = planningPolicy(1000000, { foreshadowingPreset: 'custom', foreshadowingStages: ['旧梦', '真相'], foreshadowingDensity: 'high' })
  expect(policy).toMatchObject({ plannedVolumes: 7, plannedChaptersPerVolume: 48, targetWordsPerChapter: 3000 })
  const ranges: number[] = []
  completion.mockReset().mockImplementation(async (_, prompt) => {
    expect(JSON.parse(prompt.split('\n')[0]).planningPolicy).toEqual(policy)
    if (prompt.includes('将全书总大纲')) return JSON.stringify({ volumes: Array.from({ length: 7 }, (_, i) =>
      ({ title: '第' + (i + 1) + '卷', summary: '寻找同伴', chapterCount: 10 })) })
    const [, first, last] = prompt.match(/本卷第 (\d+) 至第 (\d+) 章/)!
    const length = Number(last) - Number(first) + 1
    ranges.push(length)
    return JSON.stringify({ chapters: Array.from({ length }, (_, i) =>
      ({ title: '来信' + (Number(first) + i), targetWords: 500, scenes: ['收到信件'] })) })
  })
  const plan = await decomposeOutline({ projectName: '长篇', premise: '', outline: '远行', planningPolicy: policy })
  expect(ranges).toHaveLength(35)
  expect(Math.max(...ranges)).toBe(10)
  for (const volume of plan.volumes)
    expect(volume.chapters.map(c => c.title)).toEqual(Array.from({ length: 48 }, (_, i) => '来信' + (i + 1)))
  expect(plan.volumes.flatMap(v => v.chapters).reduce((sum, ch) => sum + ch.targetWords, 0)).toBe(1008000)
})

describe('ending architecture', () => {
  it('computes roles from all volumes, including a still-empty last volume and a single chapter book', async () => {
    const { chapterArcRole, chapterArcRoles } = await import('../../shared/planning.ts')
    expect(Array.from({ length: 4 }, (_,i) => chapterArcRole(0, 2, i, 4)))
      .toEqual(['opening','development','development','volume_finale'])
    expect(Array.from({ length: 5 }, (_,i) => chapterArcRole(1, 2, i, 5)))
      .toEqual(['volume_opening','development','climax','climax','finale'])
    expect(chapterArcRole(0, 1, 0, 1)).toBe('finale')
    const chapters = [{ id: 'a', volume_id: 'v', position: 5 }]
    expect(chapterArcRoles([{ id: 'v', order_index: 0 }, { id: 'w', order_index: 1 }], chapters).get('a')).toBe('volume_finale')
  })

  it('targets only the correct final window after a short model response, across a batch boundary', async () => {
    completion.mockReset()
    const prompts: string[] = []
    completion.mockImplementation(async (_system, prompt) => {
      prompts.push(prompt)
      if (prompt.includes('把大纲拆成')) return JSON.stringify({ volumes: [
        { title: '开端', summary: '离家', chapterCount: 1 }, { title: '归途', summary: '还乡', chapterCount: 12 },
      ] })
      const [, first, last] = prompt.match(/本卷第 (\d+) 至第 (\d+) 章/)!
      return JSON.stringify({ chapters: Array.from({ length: first === '11' ? 1 : Number(last) - Number(first) + 1 },
        (_,i) => ({ title: '路' + (Number(first) + i), summary: '走过' })) })
    })
    await decomposeOutline({ projectName: '回家', premise: '乡愁', outline: '归途漫长。' })
    expect(prompts[0]).toContain('明确标记最后一卷为终卷')
    expect(prompts[1]).toContain('卷末高潮收束')
    expect(prompts[1]).not.toContain('必须写成全书大结局')
    expect(prompts[2]).toContain('第 10 章是全书总高潮')
    expect(prompts[2]).not.toContain('必须写成全书大结局')
    for (const p of prompts.slice(3)) {
      expect(p).toContain('第 12 章必须写成全书大结局')
      expect(p).toContain('禁止以悬念')
    }
    expect(prompts).toHaveLength(5)
  })
})
