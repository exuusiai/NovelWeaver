import { gameScriptIssues } from '../../shared/game-script.ts'
import { screenplayIssues } from '../../shared/screenplay.ts'
import { getFormatProfile } from './formats.ts'
import { longFormat } from '../../shared/formats.ts'

// Full proposals need positive genre evidence. Individual scenes can focus on a subplot.
const themes: Array<[RegExp, string, RegExp]> = [
  [/末世|末日|废土/, '灾后生存与资源压力', /末世|末日|废土|灾后|幸存|避难|庇护|物资|补给|丧尸|感染|辐射|饥荒|断粮|净水|生存|食物|水源|废墟|庇护所|安全区|荒原|病毒|灾变|粮食|药品|粮仓|饥饿|食粮|罐头/],
  [/恋爱|言情|好感/, '感情发展与关系变化', /爱|好感|亲密|感情|信任|约会|心动|恋|牵手|告白|暧昧/],
  [/道德|伦理/, '两难抉择与后果', /道德|两难|选择|抉择|选项|取舍|牺牲|代价|救|放弃|背叛|伦理|分配/],
  [/玄幻|奇幻/, '超凡力量与世界规则', /玄幻|奇幻|魔|灵|法术|修炼|异能|境界|神|龙|秘境|超凡|诅咒/],
  [/仙侠|修仙/, '修行与师门因果', /仙|修|宗门|师门|剑|灵|渡劫|道法/],
  [/悬疑|推理/, '疑点、证据与推断', /悬疑|疑|谜|案|线索|证|调查|推理|真相|失踪|秘密/],
  [/科幻|赛博/, '技术设定及其影响', /科幻|科技|技术|未来|星|航天|智能|机[器甲]|太空|量子|义体|芯片|算法|基因|宇宙|赛博|仿生|时空/],
  [/都市/, '当代城市生活', /都市|城市|公司|公寓|地铁|街|职场|社区|上班|写字楼|校园/],
  [/历史|年代/, '时代背景与社会制度', /朝|代|年|帝|王|史|国|军|战|官|宫|府/],
  [/权谋|阵营/, '势力博弈与利益交换', /权|派|盟|阵营|谋|宫|势力|利益|朝|背叛|交易/],
  [/多结局/, '分支通向不同结局', /结局|分支|路线|结尾/],
]
const tropes = [
  ['午夜列车', '午夜的列车', '午夜末班车', '幽灵列车', '鬼列车', '逆时站台', '折返站'],
  ['规则怪谈', '怪谈规则', '诡异守则', '生存怪谈'],
]

export function buildGenreContract(formatType: string, genreTags: string | readonly string[], premise = '') {
  const profile = getFormatProfile(formatType)
  const tags = (typeof genreTags === 'string' ? genreTags.split(/[·,，、;；/|#]+/) : genreTags)
    .map(t => t.trim()).filter(Boolean)
  const requested = [...tags, premise].join(' ').replace(/(?:不要|拒绝|避免|禁止|排除|不含|不写)[^。；\n]{0,30}/g, '')
  const requiredElements = themes.filter(([pattern]) => tags.some(tag => pattern.test(tag)) ||
    (!tags.length && pattern.test(requested))).map(([, label]) => label)
  return {
    formatType: longFormat(profile.id), genreTags: tags,
    requiredElements: [...new Set([...requiredElements, ...tags.filter(tag => !themes.some(([p]) => p.test(tag)))])],
    forbiddenDrift: tropes.filter(group => !group.some(word => requested.includes(word))).flat(),
    formatStructureRules: [Object.values(profile.hierarchyLabels).join(' → '), ...profile.writerDirectives],
  }
}

export type GenreContract = ReturnType<typeof buildGenreContract>
export function validateGenreAlignment(contentText: string, contract: GenreContract,
  scope: 'bootstrap' | 'world' | 'beats' | 'scene' | 'full' = 'full') {
  const issues: string[] = []
  const text = contentText.normalize('NFKC')
  const compact = text.replace(/\s/g, '')
  const drift = contract.forbiddenDrift.filter(word => compact.includes(word))
  if (drift.length) issues.push(`删除未指定的「${drift.join('、')}」情节，围绕${contract.genreTags.join('、') || '原始灵感'}重新设计冲突。`)
  const script = /^场\d+\.\s+(?:内外|内|外)\s/m.test(text) || /\bSCREENPLAY\b|\bFountain\b|幕[·\s]*序列[·\s]*场次|\b(?:INT|EXT|INT\/EXT)\.\s*\S|(?:^|\n)\s*(?:第[一二三四五六七八九十\d]+场\s*)?[内外]景[ .:·-]/i.test(text)
  const game = /^(?:# 场景ID:|\[演出:|\[旁白\]|--- 【对话树|\s*-> (?:跳转至|变量变动):)/m.test(text) || /【(?:玩家选项|节点\s*ID|跳转|触发条件)】|玩家选项|好感(?:度|值)?\s*[+\-]/i.test(text)
  if (contract.formatType === 'screenplay' && (scope === 'scene' || scope === 'full'))
    issues.push(...screenplayIssues(contentText))
  if (contract.formatType === 'game_script' && (scope === 'scene' || scope === 'full') &&
      !/^\s*【(?:节点\s*ID|玩家选项)】/.test(text))
    issues.push(...gameScriptIssues(contentText))
  const structure = contract.formatStructureRules[0]
  if (script && contract.formatType !== 'screenplay') issues.push(`移除 SCREENPLAY / Fountain 场次格式，按「${structure}」编排。`)
  if (game && contract.formatType !== 'game_script') issues.push(`移除游戏节点和数值面板，按「${structure}」编排。`)
  const plan = scope === 'bootstrap' || scope === 'beats'
  const gameBeat = plan && /^(choice|quest|consequence|merge|ending)$/im.test(text)
  if (plan && contract.formatType !== 'screenplay' && /^(opening_image|confrontation|dramatic_irony|button)$/im.test(text))
    issues.push(`请将影视节拍类型改为「${structure}」对应的类型。`)
  if (contract.formatType === 'game_script' && scope !== 'world' && !game && !gameBeat &&
      !/选项|分支|跳转|节点|任务目标|好感|状态变量|玩家选择|选择\s*[A-B]|[AB][.:、]\s*\S|→/i.test(text))
    issues.push('补充任务节点、玩家选项及其状态变化或跳转。')
  if (scope === 'full' || scope === 'bootstrap') {
    for (const [, label, evidence] of themes) {
      if (contract.requiredElements.includes(label) && !evidence.test(text)) issues.push(`缺少题材要素「${label}」，请在具体目标与冲突中体现。`)
    }
  }
  if (!text.trim()) issues.push('请提供待检查的内容。')
  return { passed: !issues.length, issues, repairInstructions: issues.join('\n') }
}
