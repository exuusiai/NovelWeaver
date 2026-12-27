import { GameScript } from '../src/components/GameScript'
import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { ActivityIcon, ActivityProvider, activityReducer } from '../src/activity-context'
import { MemoryLab } from '../src/pages/MemoryLab'
import { WorldBible } from '../src/pages/WorldBible'
import { Screenplay } from '../src/components/Screenplay'

vi.mock('../src/project-context', () => ({ useProject: () => ({ projectId: 'book' }) }))

const location = { pathname: '/write', search: '?beatId=1', hash: '', key: 'write', state: null }
const start = (controller: AbortController) => ({ type: 'start' as const, location, controller })
const finish = (controller: AbortController) => ({ type: 'finish' as const, path: '/write', controller })
const visit = (path: string) => ({ type: 'visit' as const, path })
const initial = { current: '/write', routes: {} }

describe('background activity', () => {
  it('retains concurrent requests, shows a spinner, marks off-route completion and clears on visit', () => {
    const a = new AbortController(), b = new AbortController()
    let state = activityReducer(initial, start(a))
    const render = () => renderToStaticMarkup(<ActivityIcon entry={state.routes['/write']}>写作</ActivityIcon>)
    state = activityReducer(state, start(b))
    state = activityReducer(state, visit('/storyline'))
    expect(state.routes['/write'].location.search).toBe('?beatId=1')
    expect(a.signal.aborted).toBe(false)
    state = activityReducer(state, finish(a))
    expect(render()).toContain('activity-spinner')
    state = activityReducer(state, finish(b))
    expect(render()).toContain('activity-dot')
    expect(render()).not.toContain('activity-spinner')
    state = activityReducer(state, visit('/write'))
    expect(render()).not.toContain('activity-dot')
  })
  it('retains paused drafts without signaling completion and ignores stale callbacks', () => {
    const controller = new AbortController()
    let state = activityReducer(initial, start(controller))
    state = activityReducer(state, visit('/analysis'))
    controller.abort()
    state = activityReducer(state, finish(controller))
    expect(state.routes['/write']).toMatchObject({ paused: true, unread: false, running: [] })
    state = activityReducer(state, start(new AbortController()))
    expect(activityReducer(state, finish(controller))).toBe(state)
  })
})

it('starts memory search empty, preserves explicit links and has no standalone world generator', () => {
  const render = (url: string) => renderToStaticMarkup(<MemoryRouter initialEntries={[url]}><ActivityProvider><MemoryLab /></ActivityProvider></MemoryRouter>)
  expect(render('/memory')).toMatch(/placeholder="输入关键词、人物名或剧情问题[^>]*><\/textarea>/)
  expect(render('/memory?q=潮汐')).toContain('>潮汐</textarea>')
  const bible = renderToStaticMarkup(<MemoryRouter><ActivityProvider><WorldBible /></ActivityProvider></MemoryRouter>)
  expect(bible).toContain('新建')
  expect(bible).not.toMatch(/AI 补全|AI 设定工坊|一键生成并写入设定/)
})

it('renders scene headings and distinct character, direction and dialogue lines', () => {
  const html = renderToStaticMarkup(<Screenplay text={'第2场 外景 码头 日\n船笛响起。\n船长\n（低声）\n开船。'} />)
  for (const kind of ['heading', 'action', 'cue', 'direction', 'dialogue']) expect(html).toContain('script-' + kind)
})

it('styles first appearances, voice cues and game branches without dropping text', () => {
  const html = renderToStaticMarkup(<Screenplay text={'场1. 外 码头 昏\n\n△船长登船。\n\n船长（O.S.）\n（低声）\n开船。'} />)
  expect(html).toContain('script-intro')
  expect(html).toContain('class="script-cue">船长（O.S.）')
  const game = renderToStaticMarkup(<GameScript text={'# 场景ID：SCN_01\n[演出：背景 -> 港口]\n[旁白]\n雾散了。\n船长（严肃）：开船。\n  - 选项 1：“走。”\n    -> 跳转至：SCN_02\n    -> 变量变动：[Favor += 2], [Flag = 1]'} />)
  for (const kind of ['metadata', 'stage', 'aside', 'dialogue', 'choice', 'detail']) expect(game).toContain('game-' + kind)
  expect(game).toContain('<code>[Favor += 2]</code>, <code>[Flag = 1]</code>')
  expect(game).toContain('SCN_02')
})
