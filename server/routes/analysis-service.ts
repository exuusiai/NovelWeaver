import { characterProfiles, cardData, sceneNote } from '../core/characters.ts'
import { normalizeName } from '../memory/entity-ontology.ts'
import { aliases, characterTier } from '../../shared/characters.ts'
import { bindSources } from '../core/provenance.ts'
import { db, sql } from '../core/db.ts'
import { estimateTokens } from '../memory/memory.ts'
import { analyzeManuscript, characterNameVariants, rolePair } from '../io/analyzer.ts'
import { getModelStatus } from '../core/ai.ts'
import { contentHash, analysisModelRequired, decodeRow, refreshEntityMemory } from './helpers.ts'

export function updateAnalysisJob(jobId: string, values: { status?: string; stage?: string; progress?: number; message?: string; error?: string; result?: unknown }) {
  const current = sql.get<Record<string, unknown>>('SELECT * FROM analysis_jobs WHERE id = ?', jobId)
  if (!current || current.status === 'canceled') return
  sql.run(`UPDATE analysis_jobs SET status=?, stage=?, progress=?, message=?, error=?, result=?, updated_at=? WHERE id=?`,
    values.status ?? current.status, values.stage ?? current.stage, values.progress ?? current.progress,
    values.message ?? current.message, values.error ?? current.error, values.result ? JSON.stringify(values.result) : current.result,
    sql.now(), jobId)
}

export function analysisQuality(projectId: string) {
  const run = sql.get<Record<string, unknown>>('SELECT * FROM analysis_runs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1', projectId)
  const chapters = sql.all<{ id: string; content: string }>('SELECT id, content FROM chapters WHERE project_id = ? AND LENGTH(TRIM(content)) > 0', projectId)
  const entities = sql.all<{ data: string; confidence: number; canon_status: string }>('SELECT data, confidence, canon_status FROM entities WHERE project_id = ?', projectId)
  const events = sql.all<{ chapter_id: string | null; knowledge: string }>('SELECT chapter_id, knowledge FROM events WHERE project_id = ?', projectId)
  const evidenceEntities = entities.filter((row) => { try { const data = JSON.parse(row.data); return Array.isArray(data.evidence) && data.evidence.length > 0 } catch { return false } }).length
  const linkedEvents = events.filter((row) => Boolean(row.chapter_id)).length
  const details = run?.details ? decodeRow(run).details as Record<string, unknown> : {}
  // 正文已改但分析未跟进的章节。项目至少跑过一次分析才谈"过期"：
  // analyzed_hash 为空（旧口径下分析/从未纳入）或不等于当前 content_hash 均算。
  const hasAnalysis = sql.get<{ n: number }>("SELECT COUNT(*) n FROM analysis_runs WHERE project_id = ? AND status IN ('completed','partial')", projectId)?.n ?? 0
  const staleChapters = hasAnalysis ? sql.all<{ id: string; title: string }>(`SELECT id, title FROM chapters WHERE project_id = ?
    AND content_hash != '' AND (analyzed_hash = '' OR analyzed_hash != content_hash) ORDER BY position`, projectId) : []
  const failedJobs = sql.all<{ id: string; message: string; error: string; status: string; stage: string }>("SELECT id, message, error, status, stage FROM analysis_jobs WHERE project_id = ? AND status IN ('failed','partial') ORDER BY created_at DESC LIMIT 20", projectId)
  return {
    run: run ? decodeRow(run) : null,
    candidates: {
      entities: sql.all("SELECT name FROM entities WHERE project_id=? AND canon_status='candidate' ORDER BY updated_at DESC LIMIT 6", projectId),
      facts: sql.all("SELECT subject,substr(value,1,70) value FROM story_facts WHERE project_id=? AND canon_status='candidate' ORDER BY updated_at DESC LIMIT 3", projectId),
    },
    metrics: {
      chapters: chapters.length, analyzedCharacters: chapters.reduce((sum, row) => sum + row.content.length, 0),
      estimatedInputTokens: chapters.reduce((sum, row) => sum + estimateTokens(row.content), 0),
      entities: entities.length, evidenceCoverage: entities.length ? Math.round(evidenceEntities / entities.length * 100) : 0,
      eventChapterCoverage: events.length ? Math.round(linkedEvents / events.length * 100) : 0,
      candidateCount: entities.filter((row) => row.canon_status === 'candidate').length,
      lowConfidenceCount: entities.filter((row) => row.confidence < .65).length,
      hallucinationRiskCount: entities.filter((row) => row.canon_status === 'candidate' && (row.confidence < .65 || (() => { try { const data = JSON.parse(row.data); return !Array.isArray(data.evidence) || data.evidence.length === 0 } catch { return true } })())).length,
      truncationFailures: failedJobs.filter((row) => /截断|长度上限|truncat|max.?token/i.test(`${row.message} ${row.error}`)).length,
      failedJobs: failedJobs.length,
      staleChapterCount: staleChapters.length,
      analyzed: hasAnalysis > 0,
      staleChapters: staleChapters.slice(0, 20), details,
    }, failedJobs,
  }
}

export function pendingAnalysis(projectId: string) {
  const rows = sql.all<{ id: string; content: string; analyzed_hash: string }>(
    "SELECT id,content,analyzed_hash FROM chapters WHERE project_id=? ORDER BY position", projectId)
    .filter(row => row.content.trim())
  const ids = rows.filter(row => !row.analyzed_hash || contentHash(row.content) !== row.analyzed_hash).map(row => row.id)
  return { ids, message: rows.length ? '所有章节情报已是最新。' : '尚无可分析的正文，请先写入章节。' }
}

function ontologySeed(projectId: string) {
  return sql.all<{ type: string; name: string; data: string }>(
    "SELECT type,name,data FROM entities WHERE project_id=? AND canon_status!='deprecated' ORDER BY canon_status='canon' DESC", projectId)
    .map(({ type,name,data }) => ({ type, name, aliases: aliases(cardData(data).aliases).filter(n => !rolePair(n,name)) }))
}

export async function analyzeProjectData(projectId: string, replaceCandidates = false, jobId?: string, onlyChapterIds?: string[]) {
  if (!getModelStatus().configured) throw analysisModelRequired()
  if (jobId) updateAnalysisJob(jobId, { status: 'running', stage: 'preparing', progress: 5, message: '正在读取章节并建立分析快照' })
  const allChapters = sql.all<{ id: string; title: string; content: string }>('SELECT id, title, content FROM chapters WHERE project_id = ? AND LENGTH(TRIM(content)) > 0 ORDER BY position', projectId)
  const chapters = onlyChapterIds?.length ? allChapters.filter((chapter) => onlyChapterIds.includes(chapter.id)) : allChapters
  if (!chapters.length) throw Object.assign(new Error('没有可分析的章节正文。'), { status: 400 })
  // 快照：分析开始时的稿件修订与每章内容 hash。写回前双重校验——修订号变了
  // （替换导入）或章节正文在分析期间被改，旧结果都不允许写回。
  const revisionAtStart = sql.get<{ r: number }>('SELECT import_revision r FROM projects WHERE id=?', projectId)?.r ?? 0
  const jobRevision = jobId ? sql.get<{ r: number }>('SELECT import_revision r FROM analysis_jobs WHERE id=?', jobId)?.r ?? revisionAtStart : revisionAtStart
  const hashAtStart = new Map(chapters.map((chapter) => [chapter.id, contentHash(chapter.content)]))
  const completedChapterIds = new Set<string>()
  let result: Awaited<ReturnType<typeof analyzeManuscript>>
  try {
    result = await analyzeManuscript(chapters, {
      knownEntities: ontologySeed(projectId),
      concurrency: 2,
      continueOnError: Boolean(jobId),
      shouldPause: () => jobId ? suspended(jobId) : false,
      onProgress: ({ stage, completed, total, chapterIds }) => {
        if (!jobId || suspended(jobId)) return
        if (stage === 'roster') {
          updateAnalysisJob(jobId, { stage, progress: 5 + Math.round(completed / total * 15), message: `正在核对人物名册 ${completed}/${total}` })
        } else if (stage === 'extracting') {
          chapterIds.forEach(id => completedChapterIds.add(id))
          updateAnalysisJob(jobId, { stage, progress: 20 + Math.round(completed / total * 58),
            message: `已分析 ${completed}/${total} 批 · ${completedChapterIds.size}/${chapters.length} 章`,
            result: { completedChapterIds: [...completedChapterIds], totalChapters: chapters.length } })
        }
      },
    })
  } catch (error) {
    if (error === canceled) throw error
    const stamp = sql.now()
    sql.run('INSERT INTO analysis_runs VALUES (?, ?, ?, ?, ?, ?)', sql.id(), projectId, 'failed', getModelStatus().model,
      JSON.stringify({ message: (error as Error).message }), stamp)
    if (jobId) updateAnalysisJob(jobId, { status: 'failed', stage: 'failed', progress: 100, error: (error as Error).message, message: '分析失败，可重试此任务' })
    throw error
  }
  const stamp = sql.now()
  const currentRevision = sql.get<{ r: number }>('SELECT import_revision r FROM projects WHERE id=?', projectId)?.r ?? 0
  if (currentRevision !== jobRevision) {
    // 替换导入已发生：旧修订的分析结果禁止写回新稿
    sql.run('INSERT INTO analysis_runs VALUES (?, ?, ?, ?, ?, ?)', sql.id(), projectId, 'canceled', getModelStatus().model, JSON.stringify({ message: `任务基于稿件修订 r${jobRevision}，当前已是 r${currentRevision}，结果未写入` }), stamp)
    if (jobId) updateAnalysisJob(jobId, { status: 'canceled', stage: 'canceled', progress: 100, message: `稿件已替换（r${jobRevision} → r${currentRevision}），旧分析结果已丢弃` })
    return result
  }
  // 章级校验：分析期间正文又被修改的章节，其派生结果不入库（防止旧稿污染）。
  // 实体是跨章合并的全局结果无法按章归属，因此这类修改通过 run 降级 partial 暴露。
  const changedChapterIds = chapters
    .filter((chapter) => hashAtStart.get(chapter.id) !== contentHash(sql.get<{ content: string }>('SELECT content FROM chapters WHERE id=?', chapter.id)?.content || ''))
    .map((chapter) => chapter.id)
  const changedTitleSet = new Set(chapters.filter((chapter) => changedChapterIds.includes(chapter.id)).map((chapter) => chapter.title))
  if (jobId) updateAnalysisJob(jobId, { stage: 'persisting', progress: 82, message: changedChapterIds.length
    ? `正在写入候选（${changedChapterIds.length} 个章节分析期间又被修改，其事件已跳过）`
    : '正在写入候选设定、剧情线与事实摘要' })
  const candidateIds = replaceCandidates ? sql.all<{ id: string }>(`SELECT id FROM entities WHERE project_id = ? AND canon_status = 'candidate'
    AND json_extract(data, '$.tierOverride') IS NULL AND (json_extract(data, '$.source') = 'model-analysis' OR summary LIKE '从导入文稿中出现%')`, projectId) : []
  const canonicalNames = new Map<string, string>()
  const extracted = new Set<string>()
  const entityIdByName = new Map<string, Set<string>>()
  const indexIdentity=(name:string,id:string)=>entityIdByName.set(name,new Set([...(entityIdByName.get(name)??[]),id]))
  const uniqueIdentity=(name:string)=>{const ids=[...(entityIdByName.get(name)??[])];return ids.length===1?ids[0]:undefined}
  const ambiguousIdentities:string[]=[]
  const normalized = normalizeName
  const types = new Map<string,string>()
  let updatedEntities = 0, facts = 0
  const degraded = result.failures.length + changedChapterIds.length > 0
  const transaction = db.transaction(() => {
    if (!degraded) candidateIds.forEach(({ id }) => {
      const memoryIds = sql.all<{ id: string }>('SELECT id FROM memory_chunks WHERE source_type = ? AND source_id = ?', 'entity', id)
      memoryIds.forEach((memory) => sql.run('DELETE FROM memory_fts WHERE id = ?', memory.id))
      sql.run('DELETE FROM memory_chunks WHERE source_type = ? AND source_id = ?', 'entity', id)
      sql.run('DELETE FROM relations WHERE from_entity_id = ? OR to_entity_id = ?', id, id)
      sql.run('DELETE FROM entities WHERE id = ?', id)
    })
    if (replaceCandidates && !degraded) {
      sql.run("DELETE FROM events WHERE project_id = ? AND status = 'candidate'", projectId)
      sql.run("DELETE FROM plotlines WHERE project_id = ? AND status = 'candidate'", projectId)
      sql.run("DELETE FROM story_facts WHERE project_id = ? AND canon_status = 'candidate'", projectId)
    }
    // Replace only model-derived events and their candidate summaries for rescanned chapters.
    if (onlyChapterIds && !degraded) {
      for (const chapter of chapters) {
        sql.run(`DELETE FROM story_facts AS f WHERE project_id=? AND source_chapter_id=? AND canon_status='candidate'
          AND predicate='事件摘要' AND EXISTS (SELECT 1 FROM events e WHERE e.chapter_id=f.source_chapter_id
            AND e.status='candidate' AND json_extract(e.knowledge,'$.source')='model-analysis'
            AND e.title=f.subject AND e.summary=f.value)`, projectId, chapter.id)
        sql.run(`DELETE FROM events WHERE project_id=? AND chapter_id=? AND status='candidate'
          AND json_extract(knowledge,'$.source')='model-analysis'`, projectId, chapter.id)
      }
    }
    sql.all<{ id: string; type: string; name: string; data: string }>('SELECT id, type, name, data FROM entities WHERE project_id = ?', projectId).forEach((entity) => {
      const addName = (name: string) => (entity.type === 'character' ? characterNameVariants(name) : new Set([normalized(name)])).forEach((variant) => indexIdentity(variant, entity.id))
      types.set(entity.id,entity.type)
      canonicalNames.set(entity.id, entity.name)
      addName(entity.name)
      aliases(cardData(entity.data).aliases).filter(n => !rolePair(n,entity.name)).forEach(addName)
    })
    for (const entity of changedChapterIds.length ? [] : result.entities) {
      const lookupNames = [entity.name, ...entity.aliases].flatMap((name) => entity.type === 'character' ? [...characterNameVariants(name)] : [normalized(name)])
      const matchingIds = [...new Set(lookupNames.flatMap(name => [...entityIdByName.get(name) ?? []]))]
        .filter(id => !rolePair(entity.name, canonicalNames.get(id) || '') &&
          (types.get(id) === entity.type || normalized(canonicalNames.get(id) || '') === normalized(entity.name)))
      const exact = matchingIds.filter(id => normalized(canonicalNames.get(id) || '') === normalized(entity.name))
      const knownId = exact.length === 1 ? exact[0] : matchingIds.length === 1 ? matchingIds[0] : undefined
      if(matchingIds.length>1)ambiguousIdentities.push(entity.name)
      let resolvedId=knownId
      const existing = knownId ? sql.get<{ id: string; canon_status: string; data: string; summary: string }>('SELECT id, canon_status, data, summary FROM entities WHERE project_id = ? AND id = ?', projectId, knownId) : undefined
      const priorData = cardData(existing?.data)
      const priorAliases = aliases(priorData.aliases)
      const retainedData = !onlyChapterIds && !priorData.tierOverride && priorData.source === 'model-analysis'
        ? Object.fromEntries(Object.entries(priorData).filter(([key]) => ['contextScope','contextVolume','contextNearChapter','contextPriority','pinned'].includes(key)))
        : priorData
      const { tierOverride: _ignored, ...modelData } = entity.data
      const manualNPC = priorData.tierOverride === 'npc'
      if (manualNPC) entity.summary = sceneNote(entity.summary)
      const data = { ...retainedData, ...(manualNPC ? {} : modelData),
        tier: priorData.tier, tierHint: entity.tier ?? characterTier(modelData.tier) ?? priorData.tierHint, tierOverride: priorData.tierOverride, aliases: [...new Set([...priorAliases, ...entity.aliases])], evidence: entity.evidence, source: existing && priorData.source === 'user-correction' ? 'user-correction' : 'model-analysis' }
      if (existing) {
        lookupNames.forEach((name) => indexIdentity(name, existing.id))
        if (existing.canon_status === 'candidate') {
          sql.run('UPDATE entities SET type=?, summary=?, data=?, confidence=?, updated_at=? WHERE id=?',
            entity.type, entity.summary, JSON.stringify(data), .8, stamp, existing.id)
          if (entity.type !== 'character') refreshEntityMemory(existing.id)
        }
      } else {
        const id = sql.id(); resolvedId=id; lookupNames.forEach((name) => indexIdentity(name, id))
        sql.run(`INSERT INTO entities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, projectId, entity.type, entity.name, entity.summary, JSON.stringify(data), 'candidate', .8, null, stamp, stamp)
        if (entity.type !== 'character') sql.addMemory(projectId, 'entity', id, `${entity.name}：${entity.summary}\n${JSON.stringify(data)}`, entity.summary, `${entity.name} ${entity.type}`)
      }
      if (!existing || existing.canon_status === 'candidate') updatedEntities++
      if (resolvedId) {
        if (!existing) canonicalNames.set(resolvedId, entity.name)
        if (!existing || existing.canon_status === 'candidate') types.set(resolvedId,entity.type)
        if (entity.type === 'character' && (!existing || existing.canon_status === 'candidate')) extracted.add(resolvedId)
        lookupNames.forEach((name) => indexIdentity(name, resolvedId!))
        if (!existing || existing.canon_status === 'candidate') bindSources('entity',resolvedId,chapters.map(c=>c.id))
      }
    }
    const eventIds = new Map<string, string>()
    for (const event of result.events) {
      const chapter = chapters.find(item => item.title === event.chapterTitle)
        ?? chapters.find(item => event.chapterTitle && (event.chapterTitle.startsWith(item.title) || item.title.startsWith(event.chapterTitle)))
        ?? (chapters.length === 1 ? chapters[0] : undefined)
      if (chapter && changedTitleSet.has(chapter.title)) continue
      const id = sql.id(); eventIds.set(event.title, id)
      const order = (sql.get<{ max: number }>('SELECT COALESCE(MAX(narrative_order), 0) max FROM events WHERE project_id = ?', projectId)?.max ?? 0) + 1
      sql.run(`INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, projectId, event.title, event.summary, event.storyTime, order, 'candidate', null, chapter?.id ?? null, JSON.stringify(event.participants), event.location, event.cause, event.consequence, JSON.stringify({ source: 'model-analysis' }), stamp, stamp)
      const factExists = sql.get('SELECT id FROM story_facts WHERE project_id=? AND subject=? AND predicate=? AND value=?', projectId, event.title, '事件摘要', event.summary)
      if (!factExists) {
        facts++
        sql.run('INSERT INTO story_facts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', sql.id(), projectId, event.title, '事件摘要', event.summary, chapter?.id ?? null, chapter ? allChapters.findIndex((item) => item.id === chapter.id) : 0, 65, 'candidate', event.consequence || event.summary, stamp, stamp)
      }
    }
    for (const plot of result.plotlines) {
      const prior = onlyChapterIds && sql.get<{ id: string }>(
        'SELECT id FROM plotlines WHERE project_id=? AND name=?', projectId, plot.name)
      const plotId = prior?.id ?? sql.id()
      if (!prior) sql.run('INSERT INTO plotlines (id,project_id,name,type,summary,color,status,created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', plotId, projectId, plot.name, plot.type, plot.summary, plot.type === 'main' ? '#0c6f68' : '#b7613c', 'candidate', stamp)
      plot.eventTitles.forEach((title) => { const eventId = eventIds.get(title); if (eventId) sql.run('UPDATE events SET plotline_id=? WHERE id=?', plotId, eventId) })
    }
    for (const relation of changedChapterIds.length ? [] : result.relations) {
      const from = uniqueIdentity(normalized(relation.from)); const to = uniqueIdentity(normalized(relation.to))
      if (!from || !to || from === to) continue
      const exists = sql.get<{ id: string; canon_status: string }>('SELECT id, canon_status FROM relations WHERE project_id=? AND from_entity_id=? AND to_entity_id=? AND type=?', projectId, from, to, relation.type)
      if (exists) {
        // 同型关系再次提取到：更新描述与证据（"勉强合作→生死之交"应反映最新），
        // 但作者已确认的正史关系不被模型结果改写
        if (exists.canon_status !== 'canon') {
          sql.run('UPDATE relations SET label=?, sentiment=?, strength=?, evidence=?, updated_at=? WHERE id=?', relation.label, relation.sentiment, Math.round(relation.strength), relation.evidence || '', stamp, exists.id)
          bindSources('relation',exists.id,chapters.map(c=>c.id))
        }
      } else {
        const relationId=sql.id()
        sql.run('INSERT INTO relations (id, project_id, from_entity_id, to_entity_id, type, label, sentiment, strength, valid_from, valid_to, created_at, canon_status, evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          relationId, projectId, from, to, relation.type, relation.label, relation.sentiment, Math.round(relation.strength), '', '', stamp, 'candidate', relation.evidence || '')
        bindSources('relation',relationId,chapters.map(c=>c.id))
      }
    }
    // Use the entire live book after plotlines are written, even for an incremental scan.
    const profiles = extracted.size ? characterProfiles(projectId) : undefined
    for (const id of extracted) {
      const profile = profiles?.get(id)
      if (!profile) continue
      const row = sql.get<{ summary: string; data: string }>('SELECT summary,data FROM entities WHERE id=?', id)!
      const data = cardData(row.data)
      if (data.tierOverride || data.source !== 'model-analysis') { refreshEntityMemory(id); continue }
      const compact = profile.tier === 'npc'
      // Keep the extraction hint distinct from the live, frequency-based tier.
      // A former POV character can become a one-off when the author revises a chapter.
      data.tier = profile.tier
      if (compact) {
        const kept = Object.fromEntries(Object.entries(data).filter(([k]) =>
          ['aliases','evidence','source','tier','tierHint','typeCorrection','pinned','lastReferencedChapter'].includes(k) || k.startsWith('context')))
        sql.run('UPDATE entities SET summary=?,data=? WHERE id=?', sceneNote(row.summary), JSON.stringify(kept), id)
      } else sql.run('UPDATE entities SET data=? WHERE id=?', JSON.stringify(data), id)
      refreshEntityMemory(id)
    }
    const failedChapterIds = new Set(result.failures.flatMap((failure) => failure.chapterIds))
    for (const chapter of chapters) {
      if (failedChapterIds.has(chapter.id)) continue // 失败批次的结果不存在，不得标记完成
      const snapshot = hashAtStart.get(chapter.id)
      const live = contentHash(sql.get<{ content: string }>('SELECT content FROM chapters WHERE id=?', chapter.id)?.content || '')
      if (snapshot && live === snapshot) sql.run('UPDATE chapters SET analyzed_hash=? WHERE id=?', snapshot, chapter.id)
    }
    sql.run('INSERT INTO analysis_runs VALUES (?, ?, ?, ?, ?, ?)', sql.id(), projectId, degraded ? 'partial' : 'completed', getModelStatus().model, JSON.stringify({ entities: result.entities.length, events: result.events.length, plotlines: result.plotlines.length, relations: result.relations.length, ambiguousIdentities, batches: result.batches, failures: result.failures }), stamp)
    sql.run('UPDATE projects SET updated_at=? WHERE id=?', stamp, projectId)
  })
  transaction()
  if (jobId) updateAnalysisJob(jobId, { status: degraded ? 'partial' : 'completed', stage: 'completed', progress: 100, message: degraded ? `分析完成，但 ${changedChapterIds.length} 个章节在分析期间被修改，已跳过写入；${result.failures.length} 个批次需要重试` : '分析完成', result: { totalChapters: chapters.length, updatedEntities, facts, entities: result.entities.length, events: result.events.length, plotlines: result.plotlines.length, relations: result.relations.length, ambiguousIdentities, batches: result.batches, failures: result.failures, changedChapterIds } })
  return result
}

// Only one candidate-set writer per project. Suspended workers retain their
// in-memory batches and wait for a slot again on resume.
const jobs = new Map<string, { started: boolean; onlyChapterIds?: string[] }>()
const canceled = new Error('分析任务已取消')

function suspended(id: string) {
  const status = sql.get<{ status: string }>('SELECT status FROM analysis_jobs WHERE id=?', id)?.status
  if (!status || status === 'canceled') throw canceled
  return status !== 'running'
}

export function pumpAnalysis(projectId: string) {
  const queue = sql.all<{ id: string; status: string; replace_candidates: number; incremental: number }>(
    "SELECT id,status,replace_candidates,incremental FROM analysis_jobs WHERE project_id=? AND status IN ('queued','running') ORDER BY rowid", projectId)
  if (queue.some(row => row.status === 'running' && jobs.has(row.id))) return
  const row = queue.find(row => jobs.has(row.id))
  if (!row) return
  const job = jobs.get(row.id)!
  updateAnalysisJob(row.id, { status: 'running', message: '正在分析' })
  if (job.started) return
  job.started = true
  // Recheck on dequeue and after a restart. An earlier job may already have covered the edits.
  if (row.incremental) {
    const { ids, message } = pendingAnalysis(projectId)
    if (!ids.length) {
      updateAnalysisJob(row.id, { status: 'completed', stage: 'completed', progress: 100, message, result: { totalChapters: 0 } })
      jobs.delete(row.id)
      setImmediate(() => pumpAnalysis(projectId))
      return
    }
    job.onlyChapterIds = ids
  }
  const task = row.replace_candidates === -1 ? runSecondPassJob(row.id, projectId)
    : analyzeProjectData(projectId, Boolean(row.replace_candidates) && !job.onlyChapterIds?.length, row.id, job.onlyChapterIds)
  void task.catch(error => updateAnalysisJob(row.id, {
    status: 'failed', stage: 'failed', progress: 100, message: '分析失败，请检查配置后重试。', error: (error as Error).message,
  })).finally(() => {
    jobs.delete(row.id)
    pumpAnalysis(projectId)
  })
}

export function startAnalysisJob(jobId: string, onlyChapterIds?: string[]) {
  const job = sql.get<{ project_id: string }>("SELECT project_id FROM analysis_jobs WHERE id=? AND status='queued'", jobId)
  if (!job) return
  const projectId = job.project_id
  if (!jobs.has(jobId)) jobs.set(jobId, { started: false, onlyChapterIds })
  setImmediate(() => pumpAnalysis(projectId))
}

async function runSecondPassJob(jobId: string, projectId: string) {
  try {
    updateAnalysisJob(jobId, { status: 'running', stage: 'second-pass', progress: 10, message: '正在独立复核实体与事件' })
    const chapters = sql.all<{ id: string; title: string; content: string }>('SELECT id, title, content FROM chapters WHERE project_id = ? AND LENGTH(TRIM(content)) > 0 ORDER BY position', projectId)
    if (!chapters.length) throw new Error('没有可复核的章节正文。')
    const second = await analyzeManuscript(chapters, {
      knownEntities: ontologySeed(projectId),
      concurrency: 2, continueOnError: true, shouldPause: () => suspended(jobId),
      onProgress: ({ completed, total, stage }) => {
        if (!suspended(jobId) && stage === 'extracting')
          updateAnalysisJob(jobId, { progress: 10 + Math.round(completed / total * 75), message: `复核进度 ${completed}/${total}` })
      },
    })
    if (suspended(jobId)) return
    const primaryEntities = sql.all<{ name: string; type: string }>('SELECT name, type FROM entities WHERE project_id = ?', projectId)
    const primaryEvents = sql.all<{ title: string }>('SELECT title FROM events WHERE project_id = ?', projectId)
    const entityKeys = new Set(primaryEntities.map((item) => `${item.type}:${item.name.toLowerCase()}`)); const eventKeys = new Set(primaryEvents.map((item) => item.title.toLowerCase()))
    const disagreements = [
      ...second.entities.filter((item) => !entityKeys.has(`${item.type}:${item.name.toLowerCase()}`)).map((item) => ({ kind: 'missing_entity', label: item.name, detail: `二次分析发现了主分析未记录的${item.type}` })),
      ...second.events.filter((item) => !eventKeys.has(item.title.toLowerCase())).map((item) => ({ kind: 'missing_event', label: item.title, detail: `二次分析在《${item.chapterTitle}》发现了额外事件` })),
    ]
    const metrics = { secondPassEntities: second.entities.length, secondPassEvents: second.events.length, disagreements: disagreements.length, failedBatches: second.failures.length, estimatedInputTokens: chapters.reduce((sum, chapter) => sum + estimateTokens(chapter.content), 0) }
    sql.run('INSERT INTO analysis_quality VALUES (?, ?, ?, ?, ?, ?, ?)', sql.id(), projectId, jobId, 'second-pass', JSON.stringify(metrics), JSON.stringify(disagreements), sql.now())
    updateAnalysisJob(jobId, { status: second.failures.length ? 'partial' : 'completed', stage: 'completed', progress: 100, message: `复核完成，发现 ${disagreements.length} 项分歧`, result: { metrics, disagreements, failures: second.failures } })
  } catch (error) { updateAnalysisJob(jobId, { status: 'failed', stage: 'failed', progress: 100, message: '独立复核失败', error: (error as Error).message }) }
}

// 统一的任务创建入口：导入触发、手动分析、失败重试、二次复核共用，
// 避免 INSERT 列清单在各处漂移（曾因新增 import_revision 出现占位符数量错位）。
export function createAnalysisJob(projectId: string, options: { incremental?: boolean; status?: string; message?: string; error?: string; replaceCandidates?: boolean; stage?: string } = {}) {
  const revision = sql.get<{ r: number }>('SELECT import_revision r FROM projects WHERE id=?', projectId)?.r ?? 0
  if (!options.incremental && (!options.status || options.status === 'queued')) {
    const previous = sql.all<{ id: string; status: string }>(
      "SELECT id,status FROM analysis_jobs WHERE project_id=? AND status IN ('paused','running','queued')", projectId)
    for (const row of previous) {
      if (row.status !== 'paused' && jobs.has(row.id)) continue
      updateAnalysisJob(row.id, { status: 'canceled', stage: 'canceled', message: '已由新的分析任务接替' })
      jobs.delete(row.id)
    }
  }
  const jobId = sql.id(); const stamp = sql.now()
  sql.run(`INSERT INTO analysis_jobs (id, project_id, status, stage, progress, message, error, replace_candidates, result, created_at, updated_at, import_revision, incremental)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, jobId, projectId, options.status ?? 'queued', options.stage ?? 'queued', 0,
    options.message ?? '等待开始', options.error ?? '', options.stage === 'second-pass' ? -1 : options.replaceCandidates ? 1 : 0, '{}', stamp, stamp, revision, options.incremental ? 1 : 0)
  return jobId
}

// Restart recovery: jobs interrupted by a process restart become resumable.
export function recoverInterruptedJobs() {
  sql.run("UPDATE analysis_jobs SET status='failed',stage='failed' WHERE status IN ('queued','paused') AND error!=''")
  sql.run("UPDATE analysis_jobs SET status='paused', stage='recovered', message='服务重启后已暂停，可继续运行', updated_at=? WHERE status IN ('queued','running')", sql.now())
}
