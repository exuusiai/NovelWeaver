// Bound each field before serialization, keeping both setup and ending of long material.
export function excerpt(value: string, limit: number) {
  const clean = value.trim()
  if (clean.length <= limit) return clean
  const tail = Math.floor(limit / 3)
  return clean.slice(0, limit - tail - 3) + '\n…\n' + clean.slice(-tail)
}
