// A card can participate in only one merge per batch. Keep manual choices
// first, then fill in compatible groups in the order shown to the user.
export function mergeSelection<T extends { members: { id: string }[] }>(
  groups: T[], isSelected: (group: T) => boolean = () => false,
) {
  const selected = groups.filter(isSelected)
  const taken = new Set(selected.flatMap(group => group.members.map(m => m.id)))
  const overlaps = (group: T) => group.members.some(m => taken.has(m.id))
  const blocked = new Set(groups.filter(group => !isSelected(group) && overlaps(group)))
  const all = new Set(selected)
  for (const group of groups) {
    if (overlaps(group)) continue
    all.add(group)
    group.members.forEach(m => taken.add(m.id))
  }
  return { selected, blocked, all }
}
