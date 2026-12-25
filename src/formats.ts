import { BookOpenText, Clapperboard, Gamepad2 } from 'lucide-react'
import type { LongFormat } from './types'

export const modes = {
  novel: {
    label: '长篇小说', short: '小说', unit: '章', icon: BookOpenText, kicker: 'Novel',
    audience: '长篇叙事 / 百万字网文', structure: '分卷 · 章节 · 场景节拍',
    tags: ['东方玄幻', '悬疑推理', '科幻未来', '都市言情', '古风权谋', '无限流', '群像', '慢热治愈', '爽文逆袭'],
    story: '故事线', write: '卷章写作', plot: '剧情大纲', bible: '世界百科', review: '审查',
  },
  screenplay: {
    label: '长篇剧本', short: '剧本', unit: '个序列', icon: Clapperboard, kicker: 'Screenplay',
    audience: '电影 / 电视剧集', structure: '幕 · 序列 · 场次',
    tags: ['犯罪悬疑', '家庭伦理', '职场群像', '年代剧', '公路片', '黑色喜剧', '双线叙事', '强反转', '留白'],
    story: '分幕节拍', write: '场次剧本', plot: '剧集大纲', bible: '角色与场景', review: '冲突审查',
  },
  game_script: {
    label: '长篇游戏文案', short: '游戏文案', unit: '个节点', icon: Gamepad2, kicker: 'Game script',
    audience: 'RPG / 叙事游戏 / 视觉小说', structure: '主线章 · 任务节点 · 分支对话',
    tags: ['奇幻 RPG', '视觉小说', '末世生存', '赛博朋克', '恋爱养成', '阵营博弈', '好感系统', '道德抉择', '多结局'],
    story: '任务与剧情线', write: '剧情节点', plot: '分支大纲', bible: '阵营与道具', review: '一致性审查',
  },
} satisfies Record<LongFormat, { [key: string]: string | string[] | typeof BookOpenText }>
