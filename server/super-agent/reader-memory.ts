import { sql } from '../core/db.ts'
import type { ReaderState } from '../../shared/writer-reader.ts'
import { readerSchema } from './reader-schema.ts'

// In this repository adoption writes chapters.content, not a separate
// "accepted" status. A planned slot can retain its status after commit.
// Never use chapter titles, summaries, drafts from history, or entity cards.
const accepted = `c.project_id = ? AND trim(c.content) <> '' AND (
  c.status IN ('draft','revised','imported','accepted','published','final','done')
  OR (c.status='planned' AND EXISTS (
    SELECT 1 FROM chapter_history h WHERE h.chapter_id=c.id AND h.project_id=c.project_id
  ))) AND NOT EXISTS (
    SELECT 1 FROM memory_scopes s WHERE s.kind='chapter' AND s.item_id=c.id
    AND (json_extract(s.metadata,'$.audience') IN ('author','belief') OR json_extract(s.metadata,'$.manualOnly')=1)
  )`

export function recentChapters(projectId: string, position: number) {
  return sql.all<{ content: string; position: number }>(
    `SELECT substr(c.content,-12000) content, c.position FROM chapters c WHERE ${accepted}
     AND c.position < ? ORDER BY c.position DESC LIMIT 2`, projectId, position).reverse()
}

function snapshot(projectId: string, position: number, appendId?: string): ReaderState | null {
  const row = sql.get<Record<string, string>>(
    `SELECT r.* FROM reader_snapshots r JOIN chapters c ON r.chapter_id=c.id AND r.project_id=c.project_id
     WHERE ${accepted} AND (c.position < ? OR (c.id=? AND c.position=?))
       AND r.chapter_position <= ? AND r.chapter_revision BETWEEN coalesce(c.prose_revision,c.revision) AND c.revision
     ORDER BY c.position DESC, r.chapter_revision DESC, r.created_at DESC, r.rowid DESC LIMIT 1`,
    projectId, position, appendId ?? null, position, position)
  if (!row) return null
  try {
    // Only forward validated reader fields, even for imported legacy snapshots.
    const previous = readerSchema.safeParse({
      knownFacts: JSON.parse(row.known_facts), suspicions: JSON.parse(row.suspicions),
      misconceptions: JSON.parse(row.misconceptions), rememberedClues: JSON.parse(row.remembered_clues),
      openQuestions: JSON.parse(row.open_questions), summary: row.summary,
      emotions: { curiosity: 50, tension: 50, surprise: 30, confusion: 20, ...JSON.parse(row.emotions) },
    })
    return previous.success ? previous.data : null
  } catch { return null }
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })

function recall(projectId: string, before: number, prose: string) {
  const words = new Set<string>()
  const trigrams = new Set<string>()
  for (const { segment, isWordLike } of segmenter.segment(prose)) {
    if (isWordLike && segment.length >= 2 && !/^(他们|我们|自己|什么|一个|没有|这个|那个|已经|还是|只是|然后)$/.test(segment)) words.add(segment)
  }
  // Objects often span word boundaries in Chinese. Include overlapping triples.
  for (const match of prose.matchAll(/(?=(\p{Script=Han}{3}))/gu)) trigrams.add(match[1])
  const terms = [...words].filter(w => w.length >= 3).slice(0, 24).concat([...trigrams].slice(0, 64))
  const short = [...words].filter(w => w.length === 2).slice(0, 12)
  const hasTrigram = sql.get("SELECT 1 FROM sqlite_master WHERE name='memory_search_fts'")
  const table = hasTrigram ? 'memory_search_fts' : 'memory_fts'
  const hits: string[] = []
  const seen = new Set<string>()
  function search(predicate: string, params: string[], needles: string[]) {
    // FTS only identifies candidates. Even stale/corrupt index rows cannot
    // supply text: the quote must still occur in the live manuscript.
    const rows = sql.all<{ id: string; content: string }>(
      `SELECT c.id, m.content FROM ${table} f JOIN memory_chunks m ON m.id=f.id AND f.project_id=m.project_id
       JOIN chapters c ON c.id=m.chapter_id AND c.project_id=m.project_id
       WHERE ${accepted} AND c.position < ? AND m.source_type='chapter' AND m.source_id=c.id
         AND ${predicate} AND instr(c.content,m.content)>0
       ORDER BY c.position DESC LIMIT 24`, projectId, before, ...params)
    for (const row of rows) {
      const term = needles.find(word => row.content.includes(word))
      if (!term || seen.has(row.id)) continue
      const offset = row.content.indexOf(term)
      hits.push(row.content.slice(Math.max(0, offset - 90), offset + term.length + 110))
      seen.add(row.id)
      if (hits.length === 3) break
    }
  }
  if (terms.length) search('f.content MATCH ?', [terms.map(t => '"' + t.replaceAll('"', '""') + '"').join(' OR ')], terms)
  // FTS5's trigram tokenizer cannot MATCH two-character names.
  if (short.length && hits.length < 3) search('(' + short.map(() => 'instr(f.content,?)>0').join(' OR ') + ')', short, short)
  return hits
}

export function buildReaderMemory(projectId: string, position: number, candidateProse: string, appendId?: string) {
  const recent = recentChapters(projectId, position)
  const previousReaderSnapshot = snapshot(projectId, position, appendId)
  const recalledPassages = recent.length === 2 ? recall(projectId, recent[0].position, candidateProse) : []
  return {
    input: { acceptedProseHistory: recent.map(c => c.content).join('\n\n'), previousReaderSnapshot, recalledPassages },
    stats: { recentScenes: recent.length, hasSnapshot: !!previousReaderSnapshot, recallHits: recalledPassages.length },
  }
}
