export const protocols = ['openai-chat', 'openai-responses', 'anthropic', 'gemini'] as const
export type ModelProtocol = typeof protocols[number]
export const protocolLabels: Record<ModelProtocol, string> = {
  'openai-chat': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  anthropic: 'Anthropic Messages',
  gemini: 'Google Gemini REST',
}
export const unconfigured = '未配置模型网关 — 请选择任意 API 协议并填入你的密钥'
