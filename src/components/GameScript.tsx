import { gameChoice, gameDetail, gameDialogue, gameHeader, gameStage, gameTree } from '../../shared/game-script'

// Preserve unrecognized lines in hand-edited and older documents.
function groupLines(text: string) {
  const groups: { kind: 'metadata' | 'choice' | 'body'; lines: string[] }[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    const previous = groups.at(-1)
    if (gameHeader.test(line)) {
      if (previous?.kind === 'metadata') previous.lines.push(line)
      else groups.push({ kind: 'metadata', lines: [line] })
    } else if (gameChoice.test(line)) groups.push({ kind: 'choice', lines: [line] })
    else if (previous?.kind === 'choice' && gameDetail.test(line)) previous.lines.push(line)
    else if (previous?.kind === 'body') previous.lines.push(line)
    else groups.push({ kind: 'body', lines: [line] })
  }
  return groups
}

function GameLine({ line, narration }: { line: string; narration: boolean }) {
  if (!line) return <div className="script-blank" />
  if (narration) return <div className="game-narration">{line}</div>
  if (/^-{10,}$/.test(line)) return <hr />
  if (gameStage.test(line)) return <div className="game-stage">{line}</div>
  if (line === '[旁白]') return <div className="game-aside">{line}</div>
  if (line === gameTree) return <div className="game-tree">{line}</div>
  if (gameChoice.test(line)) return <div className="game-option">{line}</div>
  const detail = line.match(gameDetail)
  if (detail) return <div className="game-detail">
    <span>{'-> ' + detail[1]}：</span>
    {detail[1] === '变量变动' ? detail[2].split(/(\[[^\]]+\])/).map((part, i) =>
      part.startsWith('[') ? <code key={i}>{part}</code> : part) : detail[2]}
  </div>
  const header = line.match(gameHeader)
  if (header) return <div><b># {header[1]}：</b>{header[2]}</div>
  const dialogue = line.match(gameDialogue)
  return dialogue ? <div className="game-dialogue"><b>{dialogue[1]}</b>{dialogue[2]}</div> : <div>{line}</div>
}

export function GameScript({ text }: { text: string }) {
  return <div className="game-script">{groupLines(text).map(({ kind, lines }, i) =>
    <div key={i} className={'game-' + kind}>
      {lines.map((line, j) => <GameLine key={j} line={line} narration={lines[j - 1] === '[旁白]'} />)}
    </div>)}</div>
}
