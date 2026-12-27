import { protocols, protocolLabels, type ModelProtocol } from '../../shared/gateway'
import { PlanningRules } from '../components/PlanningRules'
import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Check, CheckCircle2, CloudCog, Database, Download, Upload, Eye, EyeOff, KeyRound, Loader2, RefreshCw, Save, Server, ShieldCheck, Sparkles, Trash2 } from 'lucide-react'
import { userMessage, api, download, patch, post, remove, reportError } from '../api'
import { useProject } from '../project-context'
import type { Project } from '../types'
import { Badge, Button, Field, Input, Modal, Textarea, tooltip } from '../components/ui'

interface ModelStatus { protocol: ModelProtocol; strongModel: string; keyless: boolean; hasExtraHeaders: boolean; baseUrl: string; model: string; configured: boolean; mode: string; source?: string; persistence?: string; engine?: string; fallbackDescription?: string; verifiedAt?: string; lastProbeError?: string; lastProbedAt?: string; latencyMs?: number; networkLatencyMs?: number; probeType?: 'gateway' | 'minimal-generation'; embedding?: { model: string | null; enabled: boolean; total: number; embedded: number; coverage: number; auto?: boolean; lastError?: string | null; lastSweepAt?: string | null } }
type Notice = { tone: 'success' | 'error' | 'info'; message: string }

const chat = (label: string, baseUrl: string, model: string) => ({ label, baseUrl, model, protocol: 'openai-chat' as const })
const providers = {
  openai: chat('OpenAI', 'https://api.openai.com/v1', 'gpt-4.1-mini'),
  responses: { label: 'OpenAI Responses / Codex', baseUrl: 'https://api.openai.com/v1', protocol: 'openai-responses', model: 'gpt-5-mini' },
  anthropic: { label: 'Anthropic Claude', baseUrl: 'https://api.anthropic.com/v1', protocol: 'anthropic', model: 'claude-sonnet-4-5' },
  gemini: { label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', protocol: 'gemini', model: 'gemini-2.5-flash' },
  openrouter: chat('OpenRouter', 'https://openrouter.ai/api/v1', 'openrouter/auto'),
  deepseek: chat('DeepSeek', 'https://api.deepseek.com/v1', 'deepseek-chat'),
  siliconflow: chat('SiliconFlow', 'https://api.siliconflow.cn/v1', 'Qwen/Qwen3-8B'),
  zhipu: chat('智谱 GLM', 'https://open.bigmodel.cn/api/paas/v4', 'glm-4-flash'),
  kimi: chat('Moonshot Kimi', 'https://api.moonshot.cn/v1', 'moonshot-v1-32k'),
  qwen: chat('通义千问 Qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-plus'),
  ollama: chat('Ollama（本机）', 'http://127.0.0.1:11434/v1', 'qwen3:8b'),
  lmstudio: chat('LM Studio', 'http://127.0.0.1:1234/v1', ''),
  vllm: chat('vLLM', 'http://127.0.0.1:8000/v1', ''),
  oneapi: chat('OneAPI / New API', 'http://127.0.0.1:3000/v1', ''),
  micu: chat('米醋 API', 'https://www.micuapi.ai/v1', ''),
} as const

function detectProvider(baseUrl: string, protocol: ModelProtocol) {
  return (Object.entries(providers).find(([, preset]) => preset.baseUrl === baseUrl && preset.protocol === protocol)?.[0] || 'custom') as keyof typeof providers | 'custom'
}

function parseHeaders(text: string) {
  if (!text.trim()) return undefined
  try { return JSON.parse(text) } catch { throw new Error('附加请求头需要填写 JSON 对象。') }
}

export function SettingsPage() {
  const { projectId, reloadProjects } = useProject()
  const [project, setProject] = useState<Project | null>(null)
  const [model, setModel] = useState<ModelStatus | null>(null)
  const [projectForm, setProjectForm] = useState({ name: '', genre: '', premise: '', status: 'active' as 'active' | 'completed' })
  const [modelForm, setModelForm] = useState({ protocol: 'openai-chat' as ModelProtocol, baseUrl: '', model: '', strongModel: '', apiKey: '', keyless: false, embeddingModel: '', extraHeaders: '' })
  const [provider, setProvider] = useState<keyof typeof providers | 'custom'>('custom')
  const [notice, setNotice] = useState<Notice | null>(null)
  const [probing, setProbing] = useState(false)
  const [catalog, setCatalog] = useState<string[]>([])
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [keyVisible, setKeyVisible] = useState(false)
  const restoreRef = useRef<HTMLInputElement>(null)
  const [restoring, setRestoring] = useState(false)
  const [restoreNotice, setRestoreNotice] = useState('')
  const [restoreOk, setRestoreOk] = useState(false)
  const [embeddingAuto, setEmbeddingAuto] = useState(true)
  const [sweeping, setSweeping] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState('')
  const [deleting, setDeleting] = useState(false)

  const load = async () => {
    const [projectRow, modelRow] = await Promise.all([api<Project>(`/api/projects/${projectId}`), api<ModelStatus>('/api/model')])
    setProject(projectRow)
    setModel(modelRow)
    setProjectForm({ name: projectRow.name, genre: projectRow.genre, premise: projectRow.premise, status: projectRow.status === 'completed' ? 'completed' : 'active' })
    setEmbeddingAuto(modelRow.embedding?.auto ?? true)
    setModelForm((form) => ({ ...form, protocol: modelRow.protocol, keyless: modelRow.keyless, strongModel: modelRow.strongModel, baseUrl: modelRow.baseUrl, model: modelRow.model, embeddingModel: modelRow.embedding?.model || '' }))
    setProvider(detectProvider(modelRow.baseUrl, modelRow.protocol))
  }

  useEffect(() => { void load().catch(reportError) }, [projectId])

  const showNotice = (next: Notice, timeout = 5000) => {
    setNotice(next)
    window.setTimeout(() => setNotice((current) => current === next ? null : current), timeout)
  }

  const saveProject = async () => {
    setProject(await patch<Project>(`/api/projects/${projectId}`, projectForm))
    await reloadProjects()
    showNotice({ tone: 'success', message: '项目设置已保存' }, 2200)
  }

  const selectProvider = (value: keyof typeof providers | 'custom') => {
    setCatalog([])
    setProvider(value)
    if (value !== 'custom') {
      const { protocol, baseUrl, model } = providers[value]
      setModelForm({ protocol, baseUrl, model, keyless: ['ollama', 'lmstudio', 'vllm'].includes(value),
        strongModel: '', embeddingModel: '', apiKey: '', extraHeaders: '' })
    }
  }

  const saveAndProbe = async () => {
    setProbing(true)
    setNotice(null)
    try {
      const payload = {
        protocol: modelForm.protocol, strongModel: modelForm.strongModel, keyless: modelForm.keyless,
        extraHeaders: parseHeaders(modelForm.extraHeaders),
        baseUrl: modelForm.baseUrl.trim(),
        model: modelForm.model.trim(),
        embeddingModel: modelForm.embeddingModel.trim(),
        ...(modelForm.apiKey.trim() ? { apiKey: modelForm.apiKey.trim() } : {}),
      }
      const configured = await post<ModelStatus>('/api/model', payload)
      setModel(configured)
      setModelForm((form) => ({ ...form, apiKey: '', extraHeaders: '' }))
      if (!configured.configured) throw new Error('尚未填写 API Key，无法发起连接测试。')
      const verified = await post<ModelStatus>('/api/model/probe', { generate: true })
      setModel({ ...configured, ...verified })
      showNotice({ tone: 'success', message: verified.probeType === 'gateway'
        ? `网关连接成功：${verified.model}，网络延迟 ${verified.networkLatencyMs ?? verified.latencyMs} ms`
        : `模型连接成功：${verified.model}，最小响应 ${verified.latencyMs} ms` })
    } catch (caught) {
      const current = await api<ModelStatus>('/api/model').catch(() => null)
      if (current) setModel(current)
      showNotice({ tone: 'error', message: `连接失败：${(caught as Error).message}` }, 9000)
    } finally {
      window.dispatchEvent(new Event('novelweaver:model'))
      setProbing(false)
    }
  }

  const fetchCatalog = async () => {
    if (!modelForm.baseUrl.trim()) { showNotice({ tone: 'error', message: '请先填写 API Base URL。' }); return }
    setCatalogLoading(true)
    try {
      const data = await post<{ models: string[] }>('/api/model/catalog', { protocol: modelForm.protocol, extraHeaders: parseHeaders(modelForm.extraHeaders), keyless: modelForm.keyless, baseUrl: modelForm.baseUrl.trim(), apiKey: modelForm.apiKey.trim() || undefined })
      setCatalog(data.models)
      showNotice({ tone: data.models.length ? 'success' : 'info', message: data.models.length ? `已拉取 ${data.models.length} 个可用模型，点击即可填入。` : '网关返回了空的模型列表。' })
    } catch (caught) {
      setCatalog([])
      showNotice({ tone: 'error', message: `模型列表拉取失败：${(caught as Error).message}` }, 8000)
    } finally { setCatalogLoading(false) }
  }

  const toggleEmbeddingAuto = async (enabled: boolean) => {
    const status = await post<{ auto: boolean; lastError?: string | null }>(`/api/embeddings/auto`, { enabled })
    setEmbeddingAuto(status.auto ?? enabled); setModel((current) => current ? { ...current, embedding: current.embedding ? { ...current.embedding, auto: status.auto } : current.embedding } : current)
    showNotice({ tone: 'success', message: enabled ? '已恢复后台向量化。' : '已暂停后台向量化——新内容暂不发送到服务商。' })
  }
  const sweepNow = async () => {
    setSweeping(true)
    try {
      const status = await post<{ coverage: number; lastError?: string | null; total: number; embedded: number }>('/api/embeddings/backfill-now', {})
      setModel((current) => current ? { ...current, embedding: current.embedding ? { ...current.embedding, ...status } : current.embedding } : current)
      showNotice({ tone: status.lastError ? 'error' : 'success', message: status.lastError ? `处理失败：${userMessage(status.lastError)}` : `向量化完成：${status.embedded}/${status.total} 块。` }, 8000)
    } catch (caught) { showNotice({ tone: 'error', message: `处理失败：${(caught as Error).message}` }, 8000) } finally { setSweeping(false) }
  }

  const restoreBackup = async (file?: File) => {
    if (!file) return
    setRestoring(true); setRestoreNotice('')
    try {
      const text = await file.text()
      const payload = JSON.parse(text) as Record<string, unknown>
      const created = await post<{ id: string; name: string; chapters: number }>('/api/projects/restore', payload)
      setRestoreOk(true); setRestoreNotice(`已恢复为项目「${created.name}」（${created.chapters} 章）。可在左侧项目切换器中打开。`)
      await reloadProjects()
    } catch (caught) {
      setRestoreOk(false); setRestoreNotice(`恢复失败：${(caught as Error).message}。备份文件未受影响。`)
    } finally {
      if (restoreRef.current) restoreRef.current.value = ''
      setRestoring(false)
    }
  }

  const clearKey = async () => {
    const status = await post<ModelStatus>('/api/model', { clearKey: true })
    setModel(status)
    window.dispatchEvent(new Event('novelweaver:model'))
    setModelForm((form) => ({ ...form, apiKey: '', extraHeaders: '', keyless: false, embeddingModel: '' }))
    setCatalog([])
    showNotice({ tone: 'info', message: '临时密钥已清除，当前使用本地规则模式。' })
  }

  const deleteProject = async () => {
    if (!project || deleteConfirm !== project.name) return
    setDeleting(true)
    try {
      await remove(`/api/projects/${projectId}`)
      setDeleteOpen(false)
      setDeleteConfirm('')
      await reloadProjects()
    } catch (caught) {
      showNotice({ tone: 'error', message: `删除失败：${(caught as Error).message}` }, 8000)
    } finally {
      setDeleting(false)
    }
  }

  const exportProject = () => download(`/api/projects/${projectId}/export`)

  return <div className="settings-page">
    {notice && <div className={`saved-toast ${notice.tone}`}><Check size={15} /> <span>{notice.message}</span></div>}

    <PlanningRules />
    <section className="surface settings-section">
      <header><div><Database size={19} /><div><h2>项目基线</h2><p>这些信息会进入每次上下文组装</p></div></div><Button onClick={saveProject} disabled={!project || !projectForm.name.trim()}><Save size={15} /> 保存</Button></header>
      <div className="settings-form two-col"><Field label="项目名称"><Input value={projectForm.name} onChange={(event) => setProjectForm({ ...projectForm, name: event.target.value })} /></Field><Field label="题材"><Input value={projectForm.genre} onChange={(event) => setProjectForm({ ...projectForm, genre: event.target.value })} /></Field><label className={`completion-toggle ${projectForm.status === 'completed' ? 'active' : ''}`}><input type="checkbox" checked={projectForm.status === 'completed'} onChange={(event) => setProjectForm({ ...projectForm, status: event.target.checked ? 'completed' : 'active' })} /><CheckCircle2 size={18} /><span><strong>项目已完结</strong><small>标记作品正文已经完成；仍可继续编辑和分析。</small></span></label><Field label="核心命题"><Textarea rows={4} value={projectForm.premise} onChange={(event) => setProjectForm({ ...projectForm, premise: event.target.value })} /></Field></div>
    </section>

    <section className="surface settings-section">
      <header><div><CloudCog size={19} /><div><h2>模型网关</h2><p>按服务商预填，所有参数均可调整</p></div></div><Badge tone={model?.verifiedAt ? 'teal' : model?.configured ? 'amber' : 'neutral'}>{model?.verifiedAt ? '连接已验证' : model?.lastProbeError ? '连接测试失败' : model?.configured ? '已配置，尚未测试' : '本地规则模式'}</Badge></header>
      <div className="model-mode"><div className={model?.configured ? '' : 'active'}><Server size={20} /><strong>本地模式</strong><p>{model?.fallbackDescription || '规则与模板，不是本地小模型。'}</p></div><div className={model?.configured ? 'active' : ''}><Sparkles size={20} /><strong>{model?.configured ? model.model : '未配置模型网关'}</strong><p>{model?.source === 'temporary' ? '临时进程配置，服务重启后失效' : model?.source === 'environment' ? '由 .env / 环境变量配置' : '尚未配置密钥'}{model?.verifiedAt ? ` · 已于 ${new Date(model.verifiedAt).toLocaleTimeString('zh-CN')} 实测` : model?.lastProbeError ? ` · 最近测试失败：${userMessage(model.lastProbeError)}` : ' · 尚未实测连通性'}</p></div></div>
      <div className="settings-form two-col model-settings-grid">
        <Field label="API 服务商"><select className="input" value={provider} onChange={event => selectProvider(event.target.value as keyof typeof providers | 'custom')}>
          <option value="custom">自定义接口</option>{Object.entries(providers).map(([key, preset]) => <option key={key} value={key}>{preset.label}</option>)}
        </select></Field>
        <Field label="API 协议类型"><select className="input" value={modelForm.protocol} onChange={event => {
          setProvider('custom'); setCatalog([]); setModelForm({ ...modelForm, protocol: event.target.value as ModelProtocol, apiKey: '', extraHeaders: '' })
        }}>{protocols.map(p => <option key={p} value={p}>{protocolLabels[p]}</option>)}</select></Field>
        <Field label="主模型" hint="不确定模型名时，先「拉取列表」再点选。">
          <div className="model-name-row">
            <Input value={modelForm.model} onChange={(event) => { setModelForm({ ...modelForm, model: event.target.value }) }} />
            <Button variant="ghost" onClick={fetchCatalog} disabled={catalogLoading}>{catalogLoading ? <Loader2 className="spin" size={14} /> : <RefreshCw size={14} />} 拉取列表</Button>
          </div>
          {catalog.length > 0 && <div className="model-catalog">{catalog.map((name) => <button key={name} type="button" className={name === modelForm.model ? 'active' : ''} onClick={() => { setModelForm({ ...modelForm, model: name }) }}>{name}</button>)}</div>}
        </Field>
        <Field label="强模型（可选）" hint="精修或强推理时使用，留空沿用主模型。"><Input value={modelForm.strongModel} onChange={e => setModelForm({ ...modelForm, strongModel: e.target.value })} /></Field>
        <Field label="API Base URL" hint="填写服务根地址及版本路径，例如 /v1 或 /v1beta。"><Input value={modelForm.baseUrl} onChange={(event) => { setCatalog([]); setProvider('custom'); setModelForm({ ...modelForm, baseUrl: event.target.value, apiKey: '', extraHeaders: '', keyless: false }) }} placeholder="https://example.com/v1" /></Field>
        <Field label="临时 API Key" hint={model?.configured ? '同一协议和地址留空会保留密钥。临时密钥仅存在服务进程内，重启后失效。' : '仅存在当前服务进程内。需要重启后保留，请配置项目根目录的 .env。'}><div className="secret-input"><KeyRound size={15} /><Input type={keyVisible ? 'text' : 'password'} autoComplete="off" value={modelForm.apiKey} onChange={(event) => setModelForm({ ...modelForm, apiKey: event.target.value, keyless: false })} placeholder={model?.configured ? '同一网关可留空' : '粘贴 API Key'} /><button type="button" className="key-toggle" onClick={() => setKeyVisible((visible) => !visible)} {...tooltip(keyVisible ? '隐藏密钥' : '显示密钥')}>{keyVisible ? <EyeOff size={14} /> : <Eye size={14} />}</button></div></Field>
        <label className="identity-option"><input type="checkbox" checked={modelForm.keyless} onChange={e => setModelForm({ ...modelForm, keyless: e.target.checked, apiKey: '' })} />免密接口（如本机 Ollama）</label>
        <Field label="附加请求头（可选）" hint={model?.hasExtraHeaders ? '已设置，同一网关留空保留，输入 {} 清除。' : 'JSON 对象，仅在当前服务进程保存。'}><Input type="password" autoComplete="off" value={modelForm.extraHeaders} onChange={e => setModelForm({ ...modelForm, extraHeaders: e.target.value })} /></Field>
        <Field label="Embedding 模型（可选）" hint={model?.embedding ? `已向量化 ${model.embedding.embedded}/${model.embedding.total} 块记忆（覆盖率 ${(model.embedding.coverage * 100).toFixed(0)}%）。检索按查询形态自动门控：含实体名走词法，否则走向量。${model.embedding.lastError ? `｜最近处理失败：${userMessage(model.embedding.lastError)}` : ''}` : '填写后启用向量语义检索；留空则全部使用词法检索。'}><Input value={modelForm.embeddingModel} onChange={(event) => setModelForm({ ...modelForm, embeddingModel: event.target.value })} placeholder="例如 GLM-Embedding-3" /></Field>
        <div className="privacy-embed"><label className="completion-toggle"><input type="checkbox" checked={embeddingAuto} onChange={(event) => void toggleEmbeddingAuto(event.target.checked).catch(reportError)} /><CheckCircle2 size={18} /><span><strong>后台自动向量化</strong><small>开启后，系统会把作品片段自动发送给你配置的服务商做向量化——不需要点「生成」也会发送，可能产生费用。关闭后新内容只做本地词法检索，可稍后手动处理。</small></span></label>{model?.embedding?.enabled && <Button variant="secondary" onClick={sweepNow} disabled={sweeping || !modelForm.embeddingModel.trim() && !model?.embedding?.model}><RefreshCw className={sweeping ? 'spin' : ''} size={14} /> {sweeping ? '处理中…' : '立即处理未向量化的内容'}</Button>}{model?.embedding?.lastError && <p className="form-error" style={{ marginTop: 6 }}>最近一次处理失败：{userMessage(model.embedding.lastError)}</p>}</div>
        <div className="settings-actions"><Button onClick={saveAndProbe} disabled={probing || !modelForm.baseUrl.trim() || !modelForm.model.trim()}><Sparkles size={15} /> {probing ? '正在实测…' : '保存并测试'}</Button>{model?.configured && <Button variant="ghost" onClick={clearKey} disabled={probing}>清除临时密钥</Button>}</div>
      </div>
      <p className="config-note">拉取列表只读取模型目录。保存并测试会向选定模型发送简短测试请求，最多输出 128 tokens。配置对当前服务进程的所有项目生效。{modelForm.protocol === 'anthropic' && ' Anthropic Messages 无原生向量接口，请留空 Embedding 模型。'}</p>
    </section>

    <div className="settings-split"><section className="surface settings-section compact"><header><div><ShieldCheck size={19} /><div><h2>数据与隐私</h2><p>本地 SQLite 数据库</p></div></div></header><ul><li><Check size={14} /> 点「生成」或「分析」时，会发送组装好的上下文（正文片段、设定卡、剧情摘要等）</li><li><Check size={14} /> 启用「Embedding 模型」后，后台会把作品片段发送给你配置的服务商做向量化；可在上方关闭或点「立即处理」</li><li><Check size={14} /> API Key 不写入数据库</li><li><Check size={14} /> 每次生成保留上下文快照</li><li><Check size={14} /> AI 候选不会自动写入正史</li></ul></section><section className="surface settings-section compact"><header><div><Download size={19} /><div><h2>备份与导出</h2><p>完整可迁移的项目数据</p></div></div></header><p>导出与恢复都包含章节、设定、事件、关系、事实、记忆（含向量）、审查与生成记录。文件不包含 API Key。恢复会创建为**新项目**，不覆盖现有数据。</p><Button variant="secondary" onClick={exportProject}><Download size={15} /> 导出 JSON 备份</Button><input ref={restoreRef} type="file" accept="application/json,.json" hidden onChange={(event) => restoreBackup(event.target.files?.[0])} /><Button variant="secondary" onClick={() => restoreRef.current?.click()} disabled={restoring}><Upload size={15} /> {restoring ? '恢复中…' : '导入备份恢复'}</Button>{restoreNotice && <p className={restoreOk ? 'correction-note' : 'form-error'} style={{ marginTop: 8 }}>{restoreNotice}</p>}</section></div>

    <section className="surface settings-section danger-zone"><header><div><AlertTriangle size={19} /><div><h2>危险操作</h2><p>删除后无法从应用内恢复</p></div></div><Button variant="danger" onClick={() => setDeleteOpen(true)}><Trash2 size={15} /> 删除项目</Button></header><p>永久删除当前项目的章节、设定档案、剧情线、事件、事实摘要、记忆索引和审查记录。建议先导出 JSON 备份。</p></section>

    {deleteOpen && project && <Modal title="删除项目" onClose={() => { if (!deleting) { setDeleteOpen(false); setDeleteConfirm('') } }} footer={<><Button variant="ghost" onClick={() => { setDeleteOpen(false); setDeleteConfirm('') }} disabled={deleting}>取消</Button><Button variant="danger" onClick={deleteProject} disabled={deleting || deleteConfirm !== project.name}><Trash2 size={15} /> {deleting ? '正在删除…' : '永久删除'}</Button></>}>
      <div className="delete-confirm"><AlertTriangle size={28} /><p>这会永久删除 <strong>{project.name}</strong> 及其全部创作数据，无法撤销。</p><Field label={`请输入项目名称“${project.name}”以确认`}><Input autoFocus value={deleteConfirm} onChange={(event) => setDeleteConfirm(event.target.value)} /></Field></div>
    </Modal>}
  </div>
}
