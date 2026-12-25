import { z } from 'zod'
import { fastJsonCompletion } from '../core/ai.ts'
import { screenplayIssues } from '../../shared/screenplay.ts'
import { gameScriptIssues } from '../../shared/game-script.ts'
import {
  ScreenplayDocumentSchema, GameScriptDocumentSchema, normalizeScreenplay, normalizeGameScript,
  renderScreenplay, renderGameScript, type ScriptFormat, type ScreenplayDocument, type GameScriptDocument,
} from './format-renderers.ts'

const examples = {
  screenplay: {
    scenes: [{ sceneNumber: 1, intExt: '外', location: '废弃工厂外', weatherOrMood: '雾', timeOfDay: '夜',
      blocks: [
        { type: 'action', text: '林宇（30岁，刑警队副队长）猫腰潜行至大门前。', firstAppearances: ['林宇'] },
        { type: 'dialogue', character: '林宇', parenthetical: '压低声音，对着对讲机', line: '老陈，收到没有？' },
        { type: 'sfx', text: '电流声。' },
        { type: 'dialogue', character: '老陈', voiceTag: 'O.S.', line: '马上撤出来！' },
        { type: 'transition', text: '切至' },
      ] }],
  } satisfies ScreenplayDocument,
  game_script: {
    sceneId: 'SCN_01_Alley_Night', sceneName: '雨夜的旧巷', prerequisite: '无', charactersPresent: ['玩家', '艾莉丝'],
    stageSetup: [{ kind: '背景', detail: '巷口·雨夜' }, { kind: 'BGM', detail: '低沉钢琴与雨声' }],
    sequence: [
      { type: 'narration', text: '雨下到第三个小时……' },
      { type: 'stage', kind: '立绘', detail: '艾莉丝进场 · 位置：中央 · 表情：严肃' },
      { type: 'dialogue', speaker: '艾莉丝', expression: '严肃', text: '这么晚了还独自在治安区晃悠？' },
    ],
    choices: [
      { id: 'A', text: '我是来找你的。', effects: ['Favor_Aly += 2', 'Flag_Truth = 1'], nextNode: 'SCN_01_Branch_A' },
      { id: 'B', text: '只是路过。', effects: ['Favor_Aly -= 1'], nextNode: 'SCN_01_Branch_B', branchPreview: '她收起了伞。' },
    ],
  } satisfies GameScriptDocument,
}

export function scriptInstructions(format: ScriptFormat) {
  const schema = format === 'screenplay' ? ScreenplayDocumentSchema : GameScriptDocumentSchema
  return [
    '只返回一个完全符合下列 JSON Schema 的 JSON 对象。不要 Markdown、说明、外层产物包装或排版后的正文。每个文本字段只写一行，排版由程序完成。',
    format === 'screenplay'
      ? '场号递增。动作只写能拍摄或录音的内容，人物初次亮相时将动作原文中的姓名列入 firstAppearances。不要自行加△、表演提示的外括号或台词引号。'
      : '仅写当前场景。选项 id 不重复，effects 每项写一个变量操作，保留真实跳转目标。无前置条件写无，无变量变动用空数组。',
    JSON.stringify(z.toJSONSchema(schema)),
    '结构示例（不得照搬示例剧情、人物或编号）：' + JSON.stringify(examples[format]),
  ].join('\n')
}

type InjectedStream = (messages: Array<{ role: 'system' | 'user'; content: string }>,
  options: { signal?: AbortSignal; maxTokens: number; modelOverride?: string }) =>
  AsyncIterable<{ type: 'delta' | 'done' | 'reset'; text: string }>

export async function writeScript(format: ScriptFormat, system: string, prompt: string, options: {
  signal?: AbortSignal; modelOverride?: string; maxTokens?: number; retryLimit?: number; writerStream?: InjectedStream
}) {
  const { writerStream, ...settings } = options
  const config = { maxTokens: 16000, ...settings, rejectLengthFinish: true }
  const instructions = system + '\n' + scriptInstructions(format)
  let repair = ''
  let usage: { inputTokens: number; outputTokens: number } | undefined
  for (let attempt = 0; attempt < 2; attempt++) {
    options.signal?.throwIfAborted()
    const request = instructions + repair
    let raw = ''
    if (writerStream) {
      // Only explicitly injected adapters may provide an already formatted draft.
      for await (const chunk of writerStream([{ role: 'system', content: request }, { role: 'user', content: prompt }], config)) {
        if (chunk.type === 'reset') raw = ''
        else if (chunk.type === 'delta') raw += chunk.text
        else if (!raw) raw = chunk.text
      }
      if (/^(?:第.+场\s|场\d+\.|# 场景ID：|【(?:节点|玩家选项|任务节点))/.test(raw.trim())) return { text: raw }
    } else {
      const result = await fastJsonCompletion(request, prompt, config)
      raw = result.text
      if (result.usage) {
        usage ??= { inputTokens: 0, outputTokens: 0 }
        usage.inputTokens += result.usage.prompt_tokens ?? 0
        usage.outputTokens += result.usage.completion_tokens ?? 0
      }
    }
    options.signal?.throwIfAborted()
    try {
      const text = format === 'screenplay' ? renderScreenplay(normalizeScreenplay(raw)) : renderGameScript(normalizeGameScript(raw))
      const issues = format === 'screenplay' ? screenplayIssues(text) : gameScriptIssues(text)
      if (!issues.length) return { text, usage }
      repair = issues.join('；')
    } catch (error) {
      repair = error instanceof z.ZodError
        ? error.issues.slice(0, 8).map(i => i.path.join('.') + ' ' + i.message).join('；')
        : 'JSON 语法错误或对象不完整'
    }
    repair = '\n上一版未通过校验，请按原任务修复以下问题并重新输出完整 JSON：' + repair.slice(0, 1200)
  }
  throw new Error('剧本结构校验失败，自动修复后仍未通过。请调整场景要求后重试。')
}
