export const gameHeader = /^# (场景ID|场景名称|前置条件|场上角色)：(.+)$/
export const gameStage = /^\[演出：(背景|BGM|SE|特效|立绘) -> .+\]$/
export const gameTree = '--- 【对话树 / 分支选项】 ---'
export const gameChoice = /^- 选项 (\d+)：“.+”$/
export const gameDetail = /^-> (条件|跳转至|变量变动|分支预览)：(.+)$/
export const gameDialogue = /^([^#\[：:（）]+(?:（.+?）)?：)(.+)$/

export function gameScriptIssues(text: string) {
  const issues = new Set<string>()
  for (const node of text.trim().split(/\n(?=# 场景ID：)/)) {
    const lines = node.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    if (lines.slice(0, 4).map(line => line.match(gameHeader)?.[1]).join() !== '场景ID,场景名称,前置条件,场上角色')
      issues.add('按顺序填写 # 场景ID、# 场景名称、# 前置条件、# 场上角色。')
    if (lines[4] !== '-'.repeat(80)) issues.add('场景信息后需独立一行 80 个短横线。')
    const tree = lines.indexOf(gameTree)
    if (tree < 0) {
      issues.add('添加「--- 【对话树 / 分支选项】 ---」及至少两个选项。')
      continue
    }
    if (tree <= 5) issues.add('补充演出、旁白或角色对白。')
    for (let i = 5; i < tree; i++) {
      if (lines[i] === '[旁白]') {
        if (++i >= tree || lines[i] === '[旁白]' || gameStage.test(lines[i])) issues.add('[旁白] 后另起一行写叙述。')
      } else if (!gameStage.test(lines[i]) && !gameDialogue.test(lines[i])) {
        issues.add('请使用 [演出：类型 -> 内容]、[旁白] 或角色（表情）：对白。')
      }
    }
    let count = 0
    for (let i = tree + 1; i < lines.length;) {
      const choice = lines[i++].match(gameChoice)
      if (!choice || Number(choice[1]) !== ++count) {
        issues.add('按顺序编号，例如「- 选项 1：“出发”」。')
        break
      }
      if (lines[i]?.startsWith('-> 条件：')) i++
      if (!/^-> 跳转至：\S+$/.test(lines[i++]) ||
          !/^-> 变量变动：(?:无|\[[^\[\]]+\](?:, \[[^\[\]]+\])*)$/.test(lines[i++])) {
        issues.add('每个选项须指定 -> 跳转至 和 -> 变量变动：[变量 += 数值]。')
        break
      }
      if (lines[i]?.startsWith('-> 分支预览：')) i++
    }
    if (count < 2) issues.add('对话树 / 分支选项至少需要两个玩家选项。')
  }
  return [...issues]
}
