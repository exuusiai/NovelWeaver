import { structureUnits, type LongFormat } from '../../shared/formats'
import { modes } from '../formats'

interface BlueprintProps {
  format: LongFormat
  title: string
  target: number
  words: number
  parts: number
  units: number
}

const number = (n: number) => Math.round(n).toLocaleString('zh-CN')

export function LiveBlueprint({ format, title, words, parts, units, target }: BlueprintProps) {
  const [part, unit] = structureUnits[format]
  const total = parts * units
  const script = format === 'screenplay'
  const game = format === 'game_script'
  // A planning convention only. Actual screenplay pagination depends on layout.
  const pages = Math.ceil(words / 300)
  const markers = Array.from({ length: parts }, (_, i) => i)
  const label = (i: number) => parts === 1 ? '起承转合' : !i ? '开端' : i === parts - 1 ? '收束'
    : i === parts - 2 && parts > 3 ? '高潮' : i === Math.floor(parts / 2) ? '转折' : '推进'
  return <aside className="blueprint" aria-label="实时蓝图">
    <header><span>实时蓝图</span><small>{modes[format].kicker}</small></header>
    <h2>{title.trim() || '未命名作品'}</h2>
    <p aria-live="polite">{number(words)} 字　·　{parts} {part}　·　{number(total)} {unit}</p>
    <div className="blueprint-graph" key={format}>
      <strong>{game ? '主线与分支' : script ? '分幕时间轴' : '分卷与节奏'}</strong>
      {game ? <>
        <div className="quest-track">{markers.map(i => <i key={i} title={'主线章 ' + (i + 1)} />)}</div>
        <svg viewBox="0 0 300 100" aria-hidden="true">
          <path d="M12 50H54C74 50 74 15 98 15H150Q176 15 187 50H230Q248 50 260 17H290M54 50C74 50 74 85 98 85H150Q176 85 187 50M230 50Q248 50 260 83H290" />
          {[[12,50],[54,50],[98,15],[98,85],[150,15],[150,85],[187,50],[230,50],[290,17],[290,83]].map(([x,y]) =>
            <circle key={x + '-' + y} cx={x} cy={y} r="4" />)}
        </svg>
        <div className="rhythm-labels"><span>接取任务</span><span>变量 ± 好感</span><span>结局 A / B</span></div>
      </> : <>
        <svg viewBox="0 0 300 85" aria-hidden="true">
          <path className="rhythm-line" d="M0 72 C25 74 34 36 50 39 S76 65 99 46 S130 8 154 30 S179 57 204 31 S230 -3 242 14 S263 67 300 60" />
          {markers.slice(1).map(i => <path className="rhythm-tick" key={i} d={`M${300 * i / parts} 0v85`} />)}
        </svg>
        <div className="rhythm-bars">{markers.map(i => <i key={i} style={{ backgroundSize: (100 / Math.min(40, units)) + '% 100%' }} />)}</div>
        <div className="rhythm-labels"><span>{script ? '0′' : '起笔'}</span><span>{script ? number(pages / 2) + '′' : '转折'}</span><span>{script ? pages + '′' : '落幕'}</span></div>
      </>}
      <ol tabIndex={parts > 4 ? 0 : undefined} aria-label="结构明细">
        {markers.map(i => <li key={i}><b>{String(i + 1).padStart(2, '0')}</b>
          <span>{game ? '主线章' : '第' + (i + 1) + part} · {label(i)}</span>
          <span>{units} {unit} / {script ? number(pages * i / parts) + '–' + number(pages * (i + 1) / parts) + ' 分' : number(units * target) + ' 字'}</span>
        </li>)}
      </ol>
    </div>
    <footer>
      <div><small>每{unit}目标</small><strong>{number(target)} 字</strong></div>
      <div><small>{script ? '预计时长' : game ? '任务节点' : '全书章节'}</small><strong>{script ? pages + ' 分钟' : number(total) + ' ' + unit}</strong></div>
      <small>预计 {number(total * target)} 字 · 覆盖率 {Math.round(total * target / words * 100)}%</small>
      {script && <small>按每页约 300 字、每页约 1 分钟估算</small>}
      {game && <small>分支、变量和结局为示意，可在大纲中调整</small>}
    </footer>
  </aside>
}
