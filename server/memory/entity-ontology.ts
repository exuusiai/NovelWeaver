/** Longest final head wins. Short, ambiguous heads require corroboration for automatic changes. */
const heads = {
  faction: '公司 事务所 集团 工作室 协会 商会 委员会 部门 机构 医院 学校 大学 学院 研究院 警局 公安局 法院 政府 联邦 帝国 联盟 宗门 门派 帮派 世家 家族 教派 教会 军团 骑士团 小队 议会 基地组织 财团 公会 银行 报社 电视台 剧组 科 处 研发室 项目组 宗 组织 舰队 战队 王朝 军部 办事处',
  location: '办公室 会议室 客厅 卧室 书房 厨房 阳台 大厅 大堂 楼层 走廊 楼梯间 电梯 车库 停车场 工地 地块 园区 地段 场馆 展厅 厂房 仓库 宿舍 公寓 小区 别墅 宅邸 祖宅 府邸 衙门 客栈 酒馆 咖啡馆 餐厅 便利店 超市 商场 车站 机场 码头 港口 公园 广场 街道 省城 城市 王国 共和国 国家 巷 村 镇 城 县 省 市 国 岛 山 峰 谷 洞 秘境 遗迹 空间站 舱 甲板 基地 营地 战场 监狱 病房 急诊室 诊所 实验室 图书馆 教室 礼堂 舞台 办公场所 建筑 建筑物 宫殿 城堡 避难所 轨道站',
  item: '照片 相片 合同 协议 公约 方案 计划书 图纸 蓝图 预算表 报价单 标书 撤回前原文 原文 账本 账单 发票 收据 凭证 报告 档案 卷宗 文书 信件 密信 日记 笔记 笔记本 地图 钥匙 手机 电脑 硬盘 U盘 录音 录像 监控 证件 身份证 护照 门票 车票 戒指 项链 玉佩 令牌 印章 徽章 武器 剑 飞剑 刀 枪 匕首 法宝 丹药 药剂 芯片 终端 装置 仪器 样本 礼盒 包裹 行李箱 伞 衣服 外套 物品 道具 装备 证物 文件 遗物',
  system: '体系 系统 规则 制度 功法 心法 法术 魔法 异能 机制 法则 境界 等级 货币 历法 通信协议 通讯协议 网络协议 传输协议',
}
type Kind = keyof typeof heads | 'character'
const taxonomy = Object.entries(heads).flatMap(([type, words]) =>
  words.split(' ').map(head => ({ head, type: type as Kind }))).sort((a,b) => b.head.length - a.head.length)
const headOf = (s: string) => taxonomy.find(({ head }) => s.endsWith(head))

const dependent = '母亲 父亲 哥哥 姐姐 妹妹 弟弟 妻子 丈夫 儿子 女儿 助理 秘书 老板 房东 医生 老师 前妻 前夫 上司 妈妈 爸爸 父母 爱人 同事 朋友 司机 保镖 管家 师父 师傅 爷爷 奶奶 舅舅 叔叔 姑姑 男友 女友 护卫 弟子 徒弟 师兄 师妹 师弟 师姐 侍女 侍从 随从 部下 副官 搭档 监护人 养父 养母'
const titles = '经理 警官 长老 主任 律师 医师 教授 主编 掌柜 掌门 队长 船长 教官 指挥官 将军 大人 大夫 院长 局长 校长 警探 记者 先生 女士 小姐 夫人 少爷 师长 博士 大使 总裁 董事长 总经理 祭司 神父 牧师 工程师 队员 店员 守卫 使者 店长 护士 教练'
const roles = [...dependent.split(' '), ...titles.split(' ')].sort((a,b) => b.length - a.length)
const relative = new Set(dependent.split(' '))
export const normalizeName = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/[\s·•・]/g, '')

function roleAnchor(name: string) {
  const role = roles.find(r => name.endsWith(r))
  if (!role) return
  const base = name.slice(0, -role.length)
  if (base.endsWith('的') || (relative.has(role) && base.length >= 2)) return base.replace(/的$/, '')
  // A single Han surname followed by an occupational title lacks a given name.
  if (/^\p{Script=Han}?$/u.test(base)) return ''
}

export const isNominalRoleName = (name: string) => roleAnchor(normalizeName(name)) !== undefined

export function rolePair(a: string, b: string) {
  const [short, long] = [normalizeName(a), normalizeName(b)].sort((x,y) => x.length - y.length)
  if (!short || short === long || !long.startsWith(short)) return false
  const rest = long.slice(short.length)
  return rest.startsWith('的') || roleAnchor(long) === short || !!headOf(rest)
}

export interface KnownEntity { name: string; type: string; aliases?: string[] }
type Entity = { id?: string; name: string; type: string; summary?: string }
type Relation = { type: string; from?: string; to?: string; from_entity_id?: string; to_entity_id?: string; canon_status?: string }
export interface Classification {
  type: string
  confidence: number
  reason: string
  nominal: boolean
  ownerName?: string
  relationType?: 'associated_with' | 'owns' | 'located_at' | 'member'
}

const ranges = new Map<string, Kind>([
  ['located_at','location'], ['resides_in','location'], ['位于','location'], ['居住于','location'],
  ['owns','item'], ['holds','item'], ['carries','item'], ['photographed','item'], ['signed','item'],
  ['持有','item'], ['携带','item'], ['签署','item'], ['member','faction'], ['member_of','faction'], ['加入','faction'],
  ['practices','system'], ['修炼','system'],
])
const domains = new Map<string, Kind>([['employs','faction'], ['headquartered_in','faction'], ['equipped_by','item'], ['wielded_by','item']])
const people = /^(?:是|为|系|原为|曾是)?(?:一名|一位|一个|本作的?)?(?:人类|人物|角色|[男女]?主角|[男女]?主人公|[男女]子|[男女]孩|少年|少女|年轻人|老人|[男女]性|拟人|有自我意识|机器人角色|剑灵|人工智能角色|[^\s，。]{0,8}(?:医生|律师|经理|助理|弟子|警官|侦探|船长|负责人|研究员|工程师|创始人|继承人|掌门|CEO|演员|刺客|将军|护卫|长老))(?:[，。 、]|$|的|在|是|，)/
const label = { character: '人物', faction: '组织', location: '地点', item: '物品', system: '体系' }

export function classifyEntityType(entity: Entity, relations: Relation[] = [], context: { knownEntities?: KnownEntity[] } = {}): Classification {
  const name = entity.name.trim().replace(/^[「《“]|[」》”]$/g, '')
  const summary = (entity.summary || '').trim()
  const clause = (summary.startsWith(name) ? summary.slice(name.length) : summary).replace(/^[，,：:\s]+/, '').split(/[。；！\n，,]/)[0]
  const nominal = isNominalRoleName(name)
  const head = headOf(name)
  const result = (type: string, confidence: number, reason: string): Classification => {
    const possessive = name.lastIndexOf('的')
    const base = possessive > 0 ? name.slice(0, possessive)
      : nominal ? roleAnchor(name) : head && head.head.length > 1 ? name.slice(0, -head.head.length) : ''
    const ownerName = base && (nominal || ['location','faction','item'].includes(type)) ? base : undefined
    const relationType = nominal ? 'associated_with' : type === 'item' ? 'owns' : type === 'location' ? 'located_at' : 'member'
    return { type, confidence, reason, nominal, ...(ownerName && { ownerName, relationType }) }
  }
  if (nominal) return result('character', .97, '亲属、职务或姓氏加称谓，保留独立人物')
  const person = people.test(clause) || /^(?:他|她)(?:是|曾|在|为)|^(?:男|女)[，、,]/.test(summary)
  const definition = clause.replace(/^(?:是|为|系|指|属于)/, '')
  const defined = headOf(definition)
  const measured = /^一[张份件把柄个处座家种套枚]/.test(definition)
  const descriptive = defined && (definition === defined.head || measured ||
    /^(?:彩色|黑白|位于|坐落|由)|的[^的]{1,10}$/.test(definition) || /^(?:是|为|系|指)/.test(clause)) &&
    !/^(?:他|她|负责|前往|进入|任职|持有|来自|经营|签署|携带|加入|使用)/.test(definition)
  if (person && !descriptive) return result('character', .96, '摘要明确描述人物身份')
  const shortHead = head?.head.length === 1 && (head.type === 'location' || head.type === 'item')
  const shortName = shortHead && entity.type === 'character' && /^\p{Script=Han}{2,3}$/u.test(name)
  const cue = descriptive && (defined.head.length > 1 || measured) ? defined.type : undefined
  if (shortName) {
    // A place or object mentioned in an action (指向大堂, 为项目提交图纸) is not a definition.
    const explicit = definition === defined?.head || measured || /^(?:是|系|指的是)/.test(clause) ||
      /^(?:位于|坐落|由).+的/.test(definition)
    if (!cue || !explicit) return result('character', .5, '短人名末字含义不明确，保留人物分类')
  }
  const related = relations.flatMap(r => {
    if (r.canon_status === 'deprecated') return []
    const target = r.to ?? r.to_entity_id, source = r.from ?? r.from_entity_id
    const kind = target && (target === entity.id || target === entity.name) ? ranges.get(r.type)
      : source && (source === entity.id || source === entity.name) ? domains.get(r.type) : undefined
    return kind ? [{ type: kind, predicate: r.type }] : []
  })
  const tech = head?.head === '协议' && /通信|通讯|网络|技术|传输|机制|规则|算法|握手|数据交换/.test(name + clause)
  const lexical = tech ? 'system' : head?.type
  const weak = shortHead || head?.head === '科' || head?.head === '处'
  // Even a weak head corroborates an existing type before we consult relation edges.
  const edgeType = lexical === entity.type ? undefined : related[0]?.type
  const type = lexical && !weak ? lexical : cue ?? edgeType ?? lexical
  const known = context.knownEntities?.filter(k => [k.name, ...k.aliases ?? []].some(n => normalizeName(n) === normalizeName(name)))
  if (known?.length === 1 && (!type || (weak && !cue && !related.length)))
    return result(known[0].type, .98, '与项目规范名或唯一别称一致')
  if (!type) return result(entity.type, .5, '缺少明确的类型证据，保留原分类')
  const reasons: string[] = []
  if (lexical === type) reasons.push('名称中心语「' + head!.head + '」')
  if (cue === type) reasons.push('摘要定义为' + label[type])
  for (const r of related) if (r.type === type) reasons.push('关系 ' + r.predicate + ' 指向' + label[type])
  // A lone "photographed" edge, for instance, can also describe a portrait subject.
  const conflicting = cue && cue !== type || related.some(r => r.type !== type)
  const confidence = conflicting ? .7 : reasons.length > 1 ? .99 : cue === type ? .94 : lexical === type
    ? weak && name.length <= 3 ? .68 : .96 : related[0]?.predicate === 'photographed' ? .55 : .8
  if (conflicting) reasons.push('其他证据指向不同类别，需核对')
  return result(type, confidence, reasons.join('；'))
}
