import { afterEach, describe, expect, it, vi } from 'vitest'
import { classifyEntityType, isNominalRoleName, rolePair } from '../../server/memory/entity-ontology.ts'
import { characterProfiles, weightedPageRank } from '../../server/core/characters.ts'
import { sql } from '../../server/core/db.ts'
import { setRuntimeConfig } from '../../server/core/ai.ts'
import { analyzeProjectData } from '../../server/routes/analysis-service.ts'
import { localApi } from './local-api.ts'

const { json } = localApi()
afterEach(() => { vi.unstubAllGlobals(); setRuntimeConfig({ apiKey: '' }) })

describe('ontology across settings', () => {
  it.each([
    ['顾准公司','faction','顾准'],['顾准办公室','location','顾准'],['顾准的旧照片','item','顾准'],
    ['林家的祖宅','location','林家'],['陈长老的飞剑','item','陈长老'],['青云宗','faction'],
    ['星港空间站','location'],['青冥飞剑','item'],['东海联邦','faction'],['研发室','faction'],['北塔会议室','location'],
    ['北王国','location'],['共和国','location'],['省城','location'],['东帝国','faction'],['旧照片','item'],
    ['航行法则','system'],['脑机通信协议','system'],['租赁协议','item'],['道具芯片','item'],['夜班剧组','faction'],
  ])('recognizes %s as %s', (name: string,type: string,owner?: string) => {
    const check = classifyEntityType({ name,type: 'character' })
    expect(check.type).toBe(type)
    expect(check.confidence).toBeGreaterThan(.8)
    expect(check.reason).toBeTruthy()
    if (owner) expect(check.ownerName).toBe(owner)
  })
  it.each('刘建国 张卫国 林山 苏城 高峰 叶谷 唐洞 陈岛 吴县 李省 方市 沈巷 赵村 周镇 王剑 柳刀 孙枪 夏伞 郑舱 青冥剑'.split(' '))(
    'keeps short character name %s despite a one-character head or a noisy edge', name => {
      const card = { name, type: 'character' }
      expect(classifyEntityType(card).type).toBe('character')
      for (const type of ['located_at', 'owns'])
        expect(classifyEntityType(card, [{ type, to: name }]).type).toBe('character')
    })
  it.each([
    ['苏城','苏城是江南的一座城市。','location'], ['林山','一座山','location'],
    ['青冥剑','青冥剑是一柄飞剑。','item'], ['王剑','是一把剑','item'],
    ['刘建国','刘建国走进公司的办公室。','character'], ['刘建国','刘建国为项目提交了预算表。','character'],
    ['苏城','苏城指向了A座大堂。','character'], ['林山','林山位于A地块。','character'],
  ])('uses definitions, not incidental mentions, for %s', (name, summary, type) => {
    expect(classifyEntityType({ name, type: 'character', summary }).type).toBe(type)
  })
  it.each([
    ['location', 'A地块 南园区 东地段 主场馆 新展厅 目标楼层 A座大堂 北山'],
    ['item', 'A座大堂方案 施工计划书 施工图纸 设计蓝图 年度预算表 采购报价单 工程标书 撤回前原文 信件原文 神剑'],
  ])('keeps matching %s heads when a member edge points at them', (type, names) => {
    for (const name of names.split(' ')) {
      const card = { id: 'target', name, type }
      const edge = { type: 'member', from_entity_id: 'source', to_entity_id: card.id }
      expect(classifyEntityType(card, [edge]).type, name).toBe(type)
    }
  })
  it.each('顾准的助理 顾准的秘书 马经理 张老板 李医生 王警官 赵长老 陈管家 刘主任 周律师 周雨桐母亲 副舰长的护卫 掌门的弟子'.split(' '))('keeps independent role %s', name => {
    expect(isNominalRoleName(name)).toBe(true)
    expect(classifyEntityType({ name,type: 'term' }).type).toBe('character')
  })
  it('separates roles and owners and weighs ambiguous heads against definitions and edge direction', () => {
    expect(isNominalRoleName('林南先生')).toBe(false)
    expect(rolePair('许言','许言的守卫')).toBe(true)
    expect(rolePair('许言','许言的旧照片')).toBe(true)
    for (const [summary,type] of [['调查组的办公场所','location'],['彩色四寸照片','item'],['一份合同','item'],['位于山巅的建筑','location'],['一件法宝','item'],['一个组织','faction']])
      expect(classifyEntityType({ name: '代号零',type: 'character',summary }).type).toBe(type)
    expect(classifyEntityType({ name: '高峰',type: 'character',summary: '一名警官' }).type).toBe('character')
    expect(classifyEntityType({ name: '神剑',type: 'item',summary: '一名工程师' }).type).toBe('character')
    for (const type of ['owns','carries','signed','holds','photographed','located_at']) {
      const edges = [{ from: '路遥',to: '零号',type }]
      expect(classifyEntityType({ name: '零号',type: 'character' },edges).type).toBe(type === 'located_at' ? 'location' : 'item')
      expect(classifyEntityType({ name: '路遥',type: 'character' },edges).type).toBe('character')
    }
  })
})

it('seeds extraction, rejects roster substring collisions and resolves owner aliases before persistence', async () => {
  const { id } = await json('/api/projects',{ name: '校验' })
  const root = '/api/projects/' + id
  const person = await json(root + '/entities',{ name: '韩川',type: 'character',data: { aliases: ['阿川'] } })
  await json(root + '/chapters',{ title: '报案',content: '阿川走进韩川办公室，找到韩川的旧照片。韩川的助理进来了。' })
  const prompts: string[] = []
  setRuntimeConfig({ apiKey: 'mock', baseUrl: 'https://writer.test/v1',model: 'mock' })
  vi.stubGlobal('fetch',async (_: string,init: RequestInit) => {
    const prompt = JSON.parse(String(init.body)).messages[1].content
    prompts.push(prompt)
    const content = JSON.stringify({ characters: [{ name: '韩川' },{ name: '韩川办公室' }],
      entities: ['阿川','韩川办公室','韩川的旧照片','韩川的助理'].map(name => ({
        name,type: 'character',aliases: ['韩川'], tier: 'main',
      })), plotlines: [],relations: [],events: [] })
    return Response.json({ choices: [{ message: { content } }] })
  })
  await analyzeProjectData(id)
  expect(prompts.some(p => p.includes('character|韩川|阿川') && p.includes('中心语'))).toBe(true)
  const rows = await json(root + '/entities')
  expect(rows).toHaveLength(4)
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: '韩川办公室',type: 'location' }),
    expect.objectContaining({ name: '韩川的旧照片',type: 'item' }),
    expect.objectContaining({ name: '韩川的助理',type: 'character',tier: 'npc' }),
  ]))
  expect(sql.all('SELECT type FROM relations WHERE from_entity_id=?',person.id)).toHaveLength(3)
})

it('scores dialogue, graph hubs and cross-volume reach over 240 chapters, honors explicit overrides', async () => {
  const { id } = await json('/api/projects',{ name: '群像' })
  const root = '/api/projects/' + id
  const cast = await Promise.all(['林风','米娜','阿墨','顾准的助理','马经理','陆明'].map(name =>
    json(root + '/entities',{ name,type: 'character', data: { tier: 'main' } })))
  const volumes = await Promise.all(Array.from({ length: 8 },(_,i) => json(root + '/volumes',{ title: '卷' + i })))
  const stamp = sql.now()
  for (let i = 0; i < 240; i++) {
    const cid = sql.id()
    const content = '林风说：“走吧。”\n【米娜】出发！' + (i >= 30 && i < 35 ? '阿墨喊道。'.repeat(10) : '') +
      (i === 1 ? '马经理、顾准的助理。' : '') + (i % 40 === 0 ? '有人提起陆明。' : '')
    sql.run('INSERT INTO chapters(id,project_id,title,content,position,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',cid,id,'章',content,i,stamp,stamp)
    sql.run('INSERT INTO chapter_volume_bindings VALUES (?,?,?)',cid,volumes[Math.floor(i/30)].id,i)
  }
  const scores = characterProfiles(id)
  const [one,two,arc,assistant,manager,other] = cast.map(c => scores.get(c.id)!)
  expect([one.tier,two.tier]).toEqual(['main','main'])
  expect(one.agency).toBeGreaterThan(other.agency)
  expect(arc).toMatchObject({ chapters: 5,volumeDispersion: .125,tier: 'npc' })
  expect([assistant.tier,manager.tier,other.tier]).toEqual(['npc','npc','supporting'])
  expect(one.pageRank).toBeGreaterThan(arc.pageRank)
  expect(one.salience).toBeGreaterThan(arc.salience)
  sql.run("UPDATE entities SET data=? WHERE id=?",JSON.stringify({ tierOverride: 'main' }),cast[4].id)
  expect(characterProfiles(id).get(cast[4].id)?.tier).toBe('main')
  const rank = weightedPageRank([new Map([[1,1],[2,5]]),new Map([[0,1]]),new Map([[0,5]]),new Map()])
  expect(rank[2]).toBeGreaterThan(rank[1])
  expect(rank.reduce((a,b) => a+b)).toBeCloseTo(1)
})

it('scans all buckets, rejects stale and partial requests, restores merged entities, tiers and optional links in one undo', async () => {
  const { id } = await json('/api/projects',{ name: '整理' })
  const root = '/api/projects/' + id
  const url = root + '/entities/semantic-audit'
  const create = (name: string,data = {}) => json(root + '/entities',{ name,type: 'character',data })
  const anchor = await create('顾准')
  const company = await create('顾准公司')
  await create('顾准办公室')
  const photo = await create('顾准的旧照片')
  await create('顾准的助理',{ tier:'main',aliases: ['顾准'] })
  await create('马经理',{ tier:'main' })
  await create('陈管家',{ tierOverride:'main' })
  await create('钟意',{ fullName: '钟意安' })
  await create('钟意安')
  const report = await json(url)
  expect(report.reclassify).toHaveLength(3)
  expect(report.merges).toHaveLength(1)
  expect(report.tierAdjustments).toHaveLength(2)
  const ids = (items: { id: string }[]) => items.map(x => x.id)
  const body = { version: report.version, reclassify: ids(report.reclassify),ownerLinks: [photo.id],
    tierAdjustments: ids(report.tierAdjustments), merges: ids(report.merges) }
  await json(url + '/apply',{ ...body, merges: ['bad'] },409)
  expect(sql.get('SELECT type FROM entities WHERE id=?',company.id)).toEqual({ type:'character' })
  const { editId,count } = await json(url + '/apply',body)
  expect(count).toBe(6)
  expect(sql.all('SELECT from_entity_id,to_entity_id FROM relations WHERE project_id=?',id)).toEqual([{ from_entity_id: anchor.id,to_entity_id: photo.id }])
  expect(await json(url)).toMatchObject({ reclassify:[],tierAdjustments:[],merges:[] })
  await json(url + '/apply',body,409)
  await json('/api/entity-edits/' + editId + '/undo',{})
  expect(await json(root + '/entities')).toHaveLength(9)
  expect((await json(url)).tierAdjustments).toHaveLength(2)
  expect(sql.all('SELECT id FROM relations WHERE project_id=?',id)).toHaveLength(0)
  await json('/api/entity-edits/' + editId + '/undo',{},409)
})

it('bounds a short ensemble, distinguishes active subjects, and masks inanimate possessives', async () => {
  const { id } = await json('/api/projects',{ name: '短篇' })
  const root = '/api/projects/' + id
  const leads = ['周溪','秦明','莫云','苏青','陆萤','姚月','江涛','石星','薛野','岑松','何秋','余冬']
  const cards = await Promise.all([...leads,'程晨','孟远','赵长老'].map(name =>
    json(root + '/entities',{ name,type:'character',data:{ tier:'main' } })))
  await json(root + '/entities',{ name:'程晨办公室',type:'location' })
  for (let i = 0; i < 8; i++) {
    await json(root + '/chapters',{ title:'场' + i,content:
      '程晨办公室。有人提到孟远。赵长老说：“开始。”\n' + leads.map(n => n + '：收到。').join('\n') })
  }
  const profiles = characterProfiles(id)
  const main = [...profiles.values()].filter(c => c.tier === 'main')
  expect(main.length).toBeGreaterThan(0)
  expect(main.length).toBeLessThanOrEqual(8)
  expect(profiles.get(cards[12].id)?.mentions).toBe(0)
  expect(profiles.get(cards[13].id)?.agency).toBe(0)
  expect(profiles.get(cards[0].id)?.agency).toBe(8)
  expect(profiles.get(cards[14].id)?.tier).not.toBe('main')
  const key = cards[0].id
  const initial = profiles.get(key)!.pageRank
  await json(root + '/relations',{ type:'rival',fromEntityId:key,toEntityId:cards[1].id,strength:100 })
  expect(characterProfiles(id).get(key)!.pageRank).toBeGreaterThan(initial)
})

it('undo keeps later edits intact even when an owner link moved during an alias merge', async () => {
  const { id } = await json('/api/projects',{ name:'交叉引用' })
  const root = '/api/projects/' + id
  const url = root + '/entities/semantic-audit'
  const make = (name: string,data = {}) => json(root + '/entities',{ type:'character',name,data })
  const owner = await make('李文')
  const renamed = await make('小文',{ aliases:['李文'],tierOverride:'main' })
  const item = await make('李文的信件')
  // A canonical spelling shared as an alias is ambiguous until resolved.
  const first = await json(url)
  expect(first.reclassify[0].owner).toBeUndefined()
  sql.run('UPDATE entities SET data=? WHERE id=?',JSON.stringify({ aliases:['小文'] }),owner.id)
  sql.run('UPDATE entities SET data=? WHERE id=?',JSON.stringify({ tierOverride:'main' }),renamed.id)
  const report = await json(url)
  expect(report.merges[0].targetId).toBe(renamed.id)
  const { editId } = await json(url + '/apply',{
    version:report.version,reclassify:[item.id],ownerLinks:[item.id],merges:[report.merges[0].id],
  })
  expect(sql.get('SELECT from_entity_id FROM relations WHERE to_entity_id=?',item.id)).toEqual({ from_entity_id:renamed.id })
  sql.run('UPDATE entities SET summary=? WHERE id=?','作者补充',item.id)
  await json('/api/entity-edits/' + editId + '/undo',{})
  expect(sql.get('SELECT type,summary FROM entities WHERE id=?',item.id)).toEqual({ type:'character',summary:'作者补充' })
  expect(sql.get('SELECT id FROM relations WHERE to_entity_id=?',item.id)).toBeUndefined()
  expect(sql.get('SELECT name FROM entities WHERE id=?',owner.id)).toEqual({ name:'李文' })
})
