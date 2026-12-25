import { screenplayLines } from '../../shared/screenplay'
import { GameScript } from './GameScript'

export function Screenplay({ text }: { text: string }) {
  return <div className="screenplay">{screenplayLines(text).map(({ line, kind }, i) =>
    <div key={i} className={'script-' + kind + (kind === 'action' && line.includes('△') ? ' script-intro' : '')}>
      {line}
    </div>)}</div>
}

export function ScriptPreview({ text, game }: { text: string; game: boolean }) {
  return game ? <GameScript text={text} /> : <Screenplay text={text} />
}
