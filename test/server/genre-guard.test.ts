import { describe, expect, it } from 'vitest'
import { buildGenreContract, validateGenreAlignment } from '../../server/formats/genre-guard.ts'
import { getFormatProfile } from '../../server/formats/formats.ts'
import { runDeterministicGuard } from '../../server/super-agent/writer-reader.ts'

describe('genre and format alignment', () => {
  const game = buildGenreContract('game_script', ['末世生存', '恋爱养成', '道德抉择'], '灾后营地')
  const valid = '【节点 ID】营地01\n【玩家选项】牺牲自己的净水救治同伴，好感 +1；或留给自己。\n【跳转】避难所'
  it('accepts a short uncited scene without bootstrap keywords but still blocks empty output', () => {
    const prose = '他把伞倚在门外。'
    const profile = getFormatProfile('novel')
    const contract = buildGenreContract('novel', '末世生存、恋爱、科幻')
    expect(validateGenreAlignment(prose, contract, 'bootstrap').passed).toBe(false)
    expect(runDeterministicGuard(prose, [], profile, contract).passed).toBe(true)
    expect(runDeterministicGuard('  ', [], profile, contract).passed).toBe(false)
  })
  it('accepts matching elements and node structure', () => {
    expect(validateGenreAlignment(valid, game).passed).toBe(true)
    expect(game.formatStructureRules.join('')).toContain('分支对话')
  })
  it.each(['午夜列车', '规则怪谈', 'SCREENPLAY · 幕 · 序列 · 场次', 'INT. 营地 - 夜'])('blocks %s in the full proposal but only warns in prose', drift => {
    const prose = drift + '\n' + valid
    expect(validateGenreAlignment(prose, game)).toMatchObject({ passed: false, repairInstructions: expect.stringMatching(/删除|移除/) })
    expect(runDeterministicGuard(prose, [], getFormatProfile('game_script'), game)).toMatchObject({
      passed: true, issues: expect.arrayContaining([expect.objectContaining({ severity: 'soft' })]),
    })
  })
  it('distinguishes requested crossovers and missing themes from isolated scenes', () => {
    const contract = buildGenreContract('novel', '规则怪谈', '午夜列车')
    expect(validateGenreAlignment('午夜列车里的规则怪谈', contract).passed).toBe(true)
    expect(validateGenreAlignment('【玩家选项】参加校园社团。', game).passed).toBe(false)
    expect(validateGenreAlignment('【玩家选项】参加校园社团。', game, 'scene').passed).toBe(true)
    expect(validateGenreAlignment(valid, buildGenreContract('screenplay', [])).passed).toBe(false)
  })
})

describe('Chinese screenplay output', () => {
  const profile = getFormatProfile('screenplay')
  const contract = buildGenreContract('screenplay', [])
  const sample = '第1场 内景 旧钟楼档案室 夜\n门锁咔哒一响。管理员按住口袋。\n林雾\n（压低声音）\n你也听见了？\n走廊的灯突然熄灭。'
  it('specifies new headings, accepts legacy cue blocks with or without directions, and exempts beat plans', () => {
    expect(profile.writerDirectives.join('\n')).toContain('场1. 外 废弃工厂外 雾 夜')
    expect(runDeterministicGuard(sample, [], profile).passed).toBe(true)
    expect(validateGenreAlignment(sample.replace('（压低声音）\n', ''), contract).passed).toBe(true)
    expect(validateGenreAlignment('人物关系发生变化。', contract, 'beats').passed).toBe(true)
  })
  it.each(['# 第1场 内景 档案室 夜', '第1章 雨夜', 'INT. 档案室 - 夜', '第1场 内景 档案室', '第1场 外景 码头 夜 风声大作。'])('rejects invalid headings %s', title => {
    expect(validateGenreAlignment(sample.replace(/^.+/, title), contract).passed).toBe(false)
  })
  it.each(['林雾：我来找人。', '林雾: 我来找人。', '“我来找人。”他说。', '他心想，时间不多了。'])('reports screenplay drift without blocking prose: %s', line => {
    expect(validateGenreAlignment(sample + '\n' + line, contract, 'scene').passed).toBe(false)
    expect(runDeterministicGuard(sample + '\n' + line, [], profile)).toMatchObject({
      passed: true, issues: expect.arrayContaining([expect.objectContaining({ severity: 'soft' })]),
    })
  })
})
