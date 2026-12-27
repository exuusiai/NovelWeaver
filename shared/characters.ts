export const tiers = ['main', 'supporting', 'npc'] as const
export type CharacterTier = typeof tiers[number]
export const tierLabels = { main: '主要角色', supporting: '次要角色', npc: '龙套 / NPC' }
export function characterTier(value: unknown): CharacterTier | undefined {
  return tiers.find(t => t === value)
}

export function aliases(value: unknown): string[] {
  const list = typeof value === 'string' ? value.split(/[、,，;；\n]/) : Array.isArray(value) ? value : []
  return [...new Set(list.map(name => String(name).trim()).filter(Boolean))]
}
