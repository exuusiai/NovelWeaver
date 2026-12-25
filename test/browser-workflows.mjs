// Optional smoke test. Run with Node 22, Playwright and Chrome available.
// node --import tsx test/browser-workflows.mjs
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { build } from 'vite'

const { chromium } = createRequire(import.meta.url)('playwright')
Object.assign(process.env, {
  AI_API_KEY: 'mock',
  AI_MODEL: 'deepseek-chat',
  AI_BASE_URL: 'https://deepseek.test/v1',
  AI_STRONG_MODEL: '',
  AI_EMBEDDING_MODEL: '',
  NOVELWEAVER_OFFLINE: '0',
  NOVELWEAVER_DATA_DIR: ':memory:',
  DOTENV_CONFIG_PATH: '/dev/null',
  HARNESS_MODEL_ENABLED: '0',
})

const splitCalls = []
const guideText = '来自远方的信件打开了新的谜团。'.repeat(8)
let attempts = 0
let inFlight
let releaseReader
const readerGate = new Promise(resolve => { releaseReader = resolve })
let reading = false
let pauseStream = true
let streamSignal, analysisGate
globalThis.fetch = async (url, init) => {
  if (url === 'https://deepseek.test/v1/models') return Response.json({ data: [{ id: 'deepseek-flash' }] })
  assert.equal(url, 'https://deepseek.test/v1/chat/completions')
  const body = JSON.parse(init.body)
  const prompt = body.messages.at(-1).content
  assert.equal(body.model, 'deepseek-flash')
  if (analysisGate && prompt.includes('通读以下文稿片段')) await analysisGate
  if (body.messages[0].content.includes('只写供作者审阅')) {
    return Response.json({ choices: [{ message: { content: guideText } }] })
  }
  if (prompt.includes('返回 {"directions"')) {
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      directions: ['寄出回信', '寻找信使', '藏起信封'].map(title => ({
        title, advances: '信使抵达港口', cost: '错过离港的最后一班船', relation: '两人开始互相信任', novel: ['一枚陌生的邮戳'],
      })),
    }) } }] })
  }
  if (body.stream && pauseStream) {
    pauseStream = false
    streamSignal = init.signal
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"灯塔在雨雾中亮起。"}}]}\n\n'))
        streamSignal.addEventListener('abort', () => controller.close(), { once: true })
      },
    }), { headers: { 'content-type': 'text/event-stream' } })
  }
  if (body.stream) {
    const data = JSON.stringify({ choices: [{ delta: { content: '海潮退去，小船搁浅在了沙滩上。'.repeat(20) } }] })
    return new Response(`data:${data}\r\n\r\ndata:[DONE]`, { headers: { 'content-type': 'text/event-stream' } })
  }

  let value
  if (body.messages[0].content.includes('普通但认真的首次阅读读者')) {
    reading = true
    await readerGate
    value = { summary: '读者注意到了海潮。', emotions: { confusion: 10 } }
  } else if (body.messages[0].content.includes('预期读者效果比对裁判')) {
    value = { verdict: 'match', passed: true, summary: '读者检验完成' }
  } else if (prompt.includes('将全书总大纲拆分为分卷细纲')) {
    splitCalls.push('book')
    value = { volumes: [{ title: '回环', summary: '林雾收到未来的信' }, { title: '潮汐', summary: '寻访落款人' }], plotlines: [{ name: '收信', type: 'main', events: [{ title: '收到未来的信' }] }] }
  } else if (prompt.includes('仅拆分指定卷')) {
    const second = prompt.includes('寻访落款人')
    splitCalls.push(second ? '潮汐' : '回环')
    if (splitCalls.length === 2) assert(prompt.includes('潮水退去时收到未来的信'))
    value = { chapters: [{ title: second ? '远行' : '神秘信封', plotlineNames: ['收信'], secretConstraints: ['信使身份'], scenes: [{ title: second ? '出港' : '夜雨' }] }] }
  } else if (prompt.startsWith('章节标题')) {
    value = '林雾拆开了信封。'
  } else if (prompt.startsWith('项目待处理审查项')) {
    value = { verdicts: [...prompt.matchAll(/- id=([^ ]+)/g)].map(m => ({ id: m[1], verdict: 'suggest_ignore', rationale: '有意保留' })) }
  } else if (prompt.startsWith('{')) {
    const input = JSON.parse(prompt)
    if (input.criteria) {
      value = { checks: input.criteria.map(name => ({ name, status: 'pass', detail: '通过', evidenceIds: [] })) }
    } else {
      if (input.task.operation === 'outline') {
        if (input.task.goal.includes('五步构思')) {
          for (let i = 1; i <= 5; i++) assert(input.task.goal.includes('作者微调' + i))
        }
        attempts++
        if (attempts === 1) return Response.json({ error: { message: '请重试' } }, { status: 503 })
        if (attempts === 2) {
          inFlight = init.signal
          await delay(8000, null, { signal: inFlight })
        }
      }
      const text = input.task.operation === 'plot' && input.task.goal.includes('3 个不同方向')
        ? JSON.stringify([{ title: '寄出回信', advances: '信使抵达', cost: '信件遗失', relation: '互相信任' }])
        : input.task.operation === 'outline' ? '# 回环来信\n拆开神秘信封'
        : input.task.operation === 'setting' ? '{"role":"信使"}' : guideText
      value = { kind: input.task.artifactType, text, evidenceIds: [] }
    }
  } else {
    value = { characters: [], entities: [], events: [], relations: [], plotlines: [] }
  }
  return Response.json({ choices: [{ message: { content: typeof value === 'string' ? value : JSON.stringify(value) } }] })
}

const { app } = await import('../server/index.ts')
const { sql } = await import('../server/db.ts')
const out = await mkdtemp(join(tmpdir(), 'nw-smoke-'))
let browser, server
try {
  await build({ envDir: false, build: { outDir: out, emptyOutDir: false }, logLevel: 'error' })
  const web = express()
  web.use('/api', (req, res, next) => { req.url = req.originalUrl; return app(req, res, next) })
  web.use(express.static(out))
  web.get('/{*any}', (_req, res) => res.sendFile(join(out, 'index.html')))
  server = web.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const errors = []
  const searches = []
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 1480, height: 960 } })
  page.setDefaultTimeout(8000)
  page.on('request', req => { if (new URL(req.url()).pathname.endsWith('/search')) searches.push(req.url()) })
  page.on('pageerror', err => { console.error(err.message); errors.push(err.message) })
  page.on('response', r => { if (r.status() >= 400) errors.push(r.status() + ' ' + r.url().split('?')[0]) })
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort())

  const click = async (name, root = page) => root.getByRole('button', { name, exact: true }).first().click()
  const wait = async text => page.getByText(text, { exact: false }).first().waitFor({ state: 'visible' })
  const go = async name => name === '创作首页' ? page.locator('.sidebar .brand').click()
    : page.locator('aside.sidebar').getByText(name, { exact: true }).click()
  const modal = page.getByRole('dialog')
  const checkDesktop = async label => {
    const initial = page.viewportSize()
    for (const width of [1280, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 })
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      const problems = await page.evaluate(() => {
        const bad = []
        for (const group of document.querySelectorAll('.page-container:not([hidden]),.topbar,.top-actions,.plot-page,.pipeline-row,.modal[open],.modal[open] footer,.guide-suggestion,.outline-workbench > header,.storyline-studio,.format-switcher-head,.review-hero,.analysis-hero,.import-zone,.settings-actions,.graph-toolbar,.launcher,.button-row')) {
          if (!group.clientWidth) continue
          if (group.scrollWidth > group.clientWidth + 2) bad.push([group.className, 'overflow', group.scrollWidth - group.clientWidth])
          const buttons = [...group.querySelectorAll(':scope > button')].map(el => el.getBoundingClientRect()).filter(r => r.height && r.width)
          buttons.forEach((box,i) => {
            for (const other of buttons.slice(i+1)) {
              const dx = Math.max(box.left,other.left) - Math.min(box.right,other.right)
              const dy = Math.max(box.top,other.top) - Math.min(box.bottom,other.bottom)
              if (dx < 8 && dy < 8) bad.push([group.className, 'spacing', dx, dy])
            }
          })
        }
        return bad
      })
      assert.deepEqual(problems, [], label + ' ' + width + ': ' + JSON.stringify(problems))
    }
    await page.setViewportSize(initial)
  }
  await page.goto(base)
  await click('下一步', modal)
  await wait('安排故事的转折')
  await click('跳过', modal)
  await page.reload()
  await click('新手教程')
  await click('去首页试试')
  console.log('PASS first-run onboarding, skip, reopen and jump')
  await wait('DeepSeek-V4.1-Flash · 1214 已配置')
  await checkDesktop('home')
  const screenshot = async name => {
    if (process.env.NW_SCREENSHOTS) await page.screenshot({ path: process.env.NW_SCREENSHOTS + '/' + name + '.png' })
  }
  await screenshot('shelf')
  // Assert that the shared-element animations actually start in Chrome.
  await page.evaluate(() => {
    window.flowAnimations = []
    document.addEventListener('animationstart', e => {
      if (e.pseudoElement?.startsWith('::view-transition')) window.flowAnimations.push(e.pseudoElement)
    })
  })
  await click('创作新项目')
  await modal.getByLabel('作品书名').fill('回环')
  await modal.getByLabel('目标总字数').fill('240000')
  assert.match(await page.locator('.blueprint').innerText(), /80 章/)
  await click('100万')
  assert.equal(await modal.getByLabel('预计卷数').inputValue(), '7')
  assert.equal(await modal.getByLabel('每卷预计章数').inputValue(), '48')
  await modal.getByLabel('伏笔阶段').selectOption('light')
  await click('30万')
  await modal.getByLabel('预计卷数').fill('4')
  await modal.getByLabel('每章目标字数').fill('3750')
  assert.equal(await modal.getByLabel('每卷预计章数').inputValue(), '20')
  const blueprint = page.locator('.blueprint')
  assert.match(await blueprint.innerText(), /3,750 字/)
  await page.waitForFunction(() => window.flowAnimations.includes('::view-transition-group(book)'))
  await screenshot('setup')
  await click('长篇剧本')
  assert.match(await blueprint.innerText(), /80 场/)
  assert.match(await blueprint.innerText(), /1000 分钟/)
  await click('长篇游戏文案')
  assert.match(await blueprint.innerText(), /80 任务/)
  assert.equal(await blueprint.locator('.quest-track i').count(), 4)
  await click('长篇小说')
  await click('直接进入空白工作台')
  await page.waitForURL(base + '/storyline')
  await page.locator('.brand').getByText('回环').waitFor()
  assert.equal(await page.locator('.brand progress').getAttribute('max'), '300000')
  await page.waitForFunction(() => window.flowAnimations.includes('::view-transition-group(spine)'))
  await go('总览看板')
  await page.locator('.project-brief h2').getByText('回环').waitFor()
  await checkDesktop('dashboard')
  for (const name of ['TXT','Markdown','Word（DOCX）','EPUB','JSON 备份']) {
    const [file] = await Promise.all([page.waitForEvent('download'),click(name)])
    assert.equal(await file.failure(),null)
  }
  console.log('PASS all Dashboard export formats')
  await go('大纲与故事线')
  assert.equal(await page.locator('.sidebar a[href="/plot"]').count(), 0)
  assert.equal(await page.locator('.sidebar a[href="/storyline"]').count(), 1)
  await page.goto(base + '/plot')
  await page.waitForURL(base + '/storyline')
  // The gateway below models a small two-volume book, one chapter per volume.
  await wait('轻量伏笔')
  await click('篇幅与规划规则')
  await page.getByLabel('目标总字数').fill('6000')
  await page.getByLabel('预计卷数').fill('2')
  await page.getByLabel('每章目标字数').fill('3000')
  await click('保存规则')
  await wait('预计 2 卷 × 1 章')
  await click('分步创作向导')
  await modal.locator('textarea').first().fill('来自未来的信')
  let releaseDraft
  const draftGate = new Promise(resolve => { releaseDraft = resolve })
  await page.route('**/plot-draft-stream', async route => { await draftGate; await route.abort() }, { times: 1 })
  await click('AI 补全本步', modal)
  await click('暂停', modal)
  releaseDraft()
  await modal.getByText('未完成，请换一版').waitFor()
  assert(await modal.getByText('↑ 采纳填入上方输入框').isDisabled())
  await click('弃用', modal)
  assert.equal(await modal.locator('textarea').first().inputValue(), '来自未来的信')
  for (let i = 1; i <= 5; i++) {
    const boxes = modal.locator('textarea')
    const count = [1, 3, 2, 2, 2][i - 1]
    if (count > 1) await boxes.nth(1).fill('其他字段' + i)
    const original = await boxes.first().inputValue()
    await click('AI 补全本步', modal)
    const review = modal.locator('.guide-suggestion')
    await review.getByText('待审阅').waitFor()
    assert.equal(await review.locator('pre').textContent(), guideText)
    assert.equal(await boxes.first().inputValue(), original)
    assert((await review.boundingBox()).y >= (await boxes.first().boundingBox()).y + (await boxes.first().boundingBox()).height)
    if (i === 1) {
      await checkDesktop('guide')
      await click('换一版', review)
      await review.getByText('待审阅').waitFor()
      await click('弃用', review)
      assert.equal(await boxes.first().inputValue(), original)
      await click('AI 补全本步', modal)
      await review.getByText('待审阅').waitFor()
      if (process.env.NW_SCREENSHOTS) await page.screenshot({ path: process.env.NW_SCREENSHOTS + '/guide.png' })
    }
    await click('↑ 采纳填入上方输入框', review)
    assert.equal(await boxes.count(), count)
    assert.equal(await boxes.first().inputValue(), guideText)
    assert.equal(await modal.locator('.guide-suggestion').count(), 0)
    if (count > 1) assert.equal(await boxes.nth(1).inputValue(), '其他字段' + i)
    await boxes.first().fill('作者微调' + i)
    if (i < 5) await click('下一步', modal)
  }
  await click('上一步', modal)
  assert.equal(await modal.locator('textarea').first().inputValue(), '作者微调4')
  await click('下一步', modal)
  console.log('PASS streamed review, adoption and editing in all five wizard steps')
  await click('一键生成完整大纲')
  await wait('生成失败')
  assert.equal(await page.getByText('一键写入全书大纲').count(),0)
  await click('一键生成完整大纲')
  for (let i = 0; i < 100 && !inFlight; i++) await delay(25)
  assert.ok(inFlight, 'The second outline request should reach the gateway')
  await click('取消生成并关闭')
  for (let i = 0; i < 100 && !inFlight.aborted; i++) await delay(25)
  assert.ok(inFlight.aborted, 'Closing the guide should cancel the model request')
  await modal.waitFor({ state: 'hidden' })
  await click('分步创作向导')
  await click('一键生成完整大纲')
  await wait('回环来信')
  await click('一键写入全书大纲')
  let releaseSplit
  const splitGate = new Promise(resolve => { releaseSplit = resolve })
  await page.route('**/api/outlines/*/split-volumes', async route => {
    await splitGate
    await route.continue()
  }, { times: 1 })
  await click('一键拆分为分卷细纲')
  await go('记忆')
  const storyNav = page.locator('.sidebar a[href="/storyline"]')
  await storyNav.locator('.activity-spinner').waitFor()
  releaseSplit()
  await storyNav.locator('.activity-dot').waitFor()
  await go('大纲与故事线')
  await storyNav.locator('.activity-dot').waitFor({ state: 'detached' })
  await wait('已写入 2 卷')
  assert.deepEqual(splitCalls, ['book'])
  const secondVolume = page.locator('.volume-branch').nth(1)
  await secondVolume.locator('summary').click()
  await secondVolume.getByText('寻访落款人').waitFor()
  await secondVolume.locator('summary').click()
  await secondVolume.getByText('寻访落款人').waitFor({ state: 'hidden' })
  await click('新建分卷')
  await click('取消', page.locator('.arc-form'))
  assert.equal(await page.locator('.volume-branch').count(), 2)
  await click('编辑分卷细纲')
  await page.getByLabel('分卷细纲', { exact: true }).fill('潮水退去时收到未来的信')
  await click('保存分卷细纲')
  await click('拆分本卷逐章细纲')
  await wait('信使身份')
  await click('编辑章节细纲')
  await page.getByLabel('章节细纲', { exact: true }).fill('夜雨中，信封上的火漆融化了。')
  await click('保存章节细纲')
  await wait('夜雨中，信封上的火漆融化了。')
  await checkDesktop('outline')
  await page.locator('.arc-form').waitFor({ state: 'hidden' })
  await page.locator('.outline-tabs').scrollIntoViewIfNeeded()
  if (process.env.NW_SCREENSHOTS) await page.screenshot({ path: process.env.NW_SCREENSHOTS + '/outline.png', fullPage: true })
  await click('进入写作台写本章 →')
  await wait('已载入故事线节拍')
  assert(page.url().includes('chapterId=') && page.url().includes('beatId='))
  assert.equal(await page.locator('.chapter-title-input').inputValue(), '第1章 · 神秘信封')
  assert(!await page.locator('.chapter-outline > div').isVisible())
  await page.locator('.chapter-outline > header button').first().click()
  await wait('潮水退去时收到未来的信')
  await wait('夜雨中，信封上的火漆融化了。')
  await go('大纲与故事线')
  console.log('PASS unified route, volume and chapter edits, scoped split and writing handoff')
  let sceneCalls = 0
  page.on('request', request => { if (request.url().endsWith('/scene-stream')) sceneCalls++ })
  await click('一键生成全书正文')
  await modal.getByText(/可能会消耗较多 Token/).waitFor()
  await modal.getByText('本次生成 1 章').waitFor()
  await checkDesktop('confirmation')
  assert.equal(await modal.getByLabel(/仅生成空白章节/).isChecked(), true)
  await modal.getByLabel(/重新生成全部章节/).check()
  await modal.getByLabel(/双视角完整模式/).check()
  if (process.env.NW_SCREENSHOTS) await page.screenshot({ path: process.env.NW_SCREENSHOTS + '/confirm.png' })
  await click('取消', modal)
  assert.equal(sceneCalls, 0)
  console.log('PASS warning, count, scope, modes and cancel before any generation')
  await click('分步剧情工坊…')
  const checkWorkshop = async () => {
    const metrics = await modal.evaluate(el => {
      const boxes = selector => [...el.querySelectorAll(selector)].map(item => item.getBoundingClientRect())
      const buttons = boxes('footer button')
      const cards = boxes('.direction-card')
      const gaps = items => items.slice(1).map((item,i) => item.left - items[i].right)
      return { gaps: gaps(buttons), cards: gaps(cards), overflow: el.scrollWidth - el.clientWidth }
    })
    assert(metrics.gaps.length >= 1 && metrics.gaps.every(gap => gap >= 10), JSON.stringify(metrics))
    assert(metrics.cards.every(gap => gap >= 12) && metrics.overflow <= 1)
  }
  let releaseDirections
  const directionGate = new Promise(resolve => { releaseDirections = resolve })
  await page.route('**/plot-directions', async route => { await directionGate; await route.continue() }, { times: 1 })
  await click('提出 3 个方向')
  await modal.getByText('暂停并重新编辑').waitFor()
  await checkWorkshop()
  releaseDirections()
  await modal.locator('.direction-card').last().waitFor()
  assert.equal(await modal.locator('.direction-card').count(), 3)
  for (const width of [1280,1440,1920]) {
    await page.setViewportSize({ width, height: 900 })
    await modal.locator('.direction-card').nth(1).click()
    assert.equal(await modal.locator('.direction-card[aria-pressed=true]').count(), 1)
    await checkWorkshop()
    if (process.env.NW_SCREENSHOTS) await page.screenshot({ path: process.env.NW_SCREENSHOTS + '/cards-' + width + '.png' })
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  console.log('PASS workshop spacing and three selectable directions')
  await modal.getByText('寄出回信', { exact: true }).click()
  await click('生成场景提纲')
  await modal.getByLabel('微调场景提纲').fill('信使决定寄出回信。')
  await click('确认场景提纲', modal)
  await click('一键写入细纲', modal)
  await wait('可在写作台历史版本中恢复')
  assert(sql.get("SELECT chapter_id FROM chapter_outlines WHERE content LIKE '%信使决定寄出回信。'"))
  console.log('PASS guided auto-fill, failure, cancellation, retry, adoption and decomposition')
  await click('伏笔台账与故事线')
  await page.locator('.storyline-lanes-section .section-bar button').click()
  await modal.locator('input').first().fill('试探')
  await click('保存节拍')
  await click('双视角写作', page.locator('.beat-card').filter({ hasText: '试探' }))
  await click('创建并绑定专属章节')
  await wait('已载入故事线节拍')
  const beat = sql.get("SELECT id,chapter_id FROM story_beats WHERE title='试探'")
  assert(beat.chapter_id)
  await page.goto(base + '/write?beatId=' + beat.id)
  await wait('已载入故事线节拍')
  assert.equal(await page.locator('.chapter-title-input').inputValue(), '第2章 · 试探')
  assert.equal(await page.locator('.sidebar nav a').first().textContent(), '总览看板')
  assert.equal(await page.locator('.sidebar a[href="/"]').count(), 1)
  const brand = page.locator('.brand')
  await brand.hover()
  assert.equal(await brand.getAttribute('aria-label'), '返回书架与创作首页')
  assert.equal(await brand.getAttribute('data-tooltip'), null)
  assert.equal(await brand.getAttribute('title'), null)
  assert.equal(await page.locator('[data-tooltip][title]').count(), 0)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.brand-hint')).opacity === '1')
  assert.equal(await page.getByRole('tooltip').count(), 0)
  await click('收起侧栏')
  await brand.hover()
  assert.equal(await page.getByRole('tooltip').textContent(), '返回书架')
  assert.equal(await brand.getAttribute('title'), null)
  await page.locator('.sidebar nav a').first().hover()
  assert.equal(await page.getByRole('tooltip').textContent(), '总览看板')
  await page.keyboard.press('Escape')
  assert(await page.getByRole('tooltip').count() === 0)
  await click('展开侧栏')
  for (const [width,height] of [[1280,720],[1440,900],[1920,1080]]) {
    await page.setViewportSize({ width, height })
    await page.waitForTimeout(200)
    const ratio = await page.evaluate(() => {
      const rect = s => document.querySelector(s).getBoundingClientRect()
      const paper = rect('.manuscript-editor')
      const editor = rect('.editor-pane')
      return { prose: paper.height / editor.height, editor: editor.width / rect('.writing-panes').width, agent: rect('.ai-panel').width }
    })
    console.log('Default writing proportions', width, height, ratio)
    assert(ratio.prose >= .75 && ratio.editor >= .56 && ratio.editor <= .63 && ratio.agent >= 400)
    assert.equal(await page.locator('#chapter-properties').getAttribute('inert'), '')
    assert.equal(await page.locator('.sa-settings[open]').count(), 0)
    assert.equal(await page.locator('.sa-settings').count(), 2)
    assert.equal(await page.locator('.chapter-outline button').first().getAttribute('aria-expanded'), 'false')
    if (process.env.NW_SCREENSHOTS) await page.screenshot({ path: process.env.NW_SCREENSHOTS + '/writing-' + width + '.png' })
  }
  const checkStudio = async (width, name) => {
    await page.setViewportSize({ width, height: 900 })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const sizes = await page.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect()
      const [pin, close] = [...document.querySelectorAll('.agent-panel-actions button')].map(el => el.getBoundingClientRect())
      const bad = [...document.querySelectorAll('.topbar,.studio-bar,.writing-layout,.editor-pane,.editor-toolbar,.ai-panel,.ai-panel *')]
        .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 2 && !el.matches('input,select'))
        .map(el => [el.className, el.clientWidth, el.scrollWidth])
      for (const group of document.querySelectorAll('.ai-panel header, .copilot-tabs, .sa-toggles, .sa-commit-actions, .task-options, .harness-options, .sa-emotions, .editor-actions, .studio-bar')) {
        const boxes = [...group.children].map(el => el.getBoundingClientRect()).filter(r => r.width && r.height)
        boxes.forEach((box, i) => {
          for (const other of boxes.slice(i + 1)) {
            if (Math.min(box.right, other.right) > Math.max(box.left, other.left) + 1 &&
                Math.min(box.bottom, other.bottom) > Math.max(box.top, other.top) + 1) bad.push([group.className, 'overlap'])
          }
        })
      }
      return { bad, horizontal: pin.top === close.top && pin.right < close.left,
        editor: rect('.editor-pane').width, agent: rect('.ai-panel').width,
        stacked: rect('.ai-panel').top >= rect('.editor-pane').bottom }
    })
    if (process.env.NW_SCREENSHOTS) await page.screenshot({ path: process.env.NW_SCREENSHOTS + '/' + name + width + '.png' })
    assert.deepEqual(sizes.bad, [], name + width + JSON.stringify(sizes))
    assert.ok(sizes.horizontal)
    if (width >= 1280) {
      assert.ok(sizes.agent >= 400 && sizes.agent / (sizes.editor + sizes.agent) >= .37)
      assert(!sizes.stacked)
    } else assert(sizes.stacked)
    console.log('PASS', name, width, sizes.editor, sizes.agent)
  }
  for (const name of ['局部改稿','任务/经典','双视角创作']) {
    await click(name)
    if (name === '双视角创作') await page.locator('.sa-settings summary').first().click()
    for (const width of [1280,1440,1920,390,320]) await checkStudio(width, name)
    await page.setViewportSize({ width: 1440, height: 900 })
  }
  await page.locator('.chapter-rail').waitFor()
  const bar = await page.locator('.studio-splitter').boundingBox()
  const agentWidth = async () => (await page.locator('.ai-panel').boundingBox()).width
  const original = await agentWidth()
  await page.mouse.move(bar.x+5, bar.y+80)
  await page.mouse.down()
  await page.mouse.move(bar.x-70, bar.y+80)
  await page.mouse.up()
  assert(await agentWidth() > original + 50, JSON.stringify([original, await agentWidth(),bar, await page.locator('.studio-splitter').getAttribute('aria-valuenow')]))
  await page.locator('.studio-splitter').press('ArrowLeft')
  assert(await agentWidth() > original + 75)
  await click('副驾宽屏')
  assert(await agentWidth() > original + 100)
  await click('禅模式')
  await page.locator('.writing-layout.is-zen').waitFor()
  for (const selector of ['.ai-panel','.topbar','.sidebar','.studio-bar','.editor-toolbar','.chapter-rail'])
    assert(!await page.locator(selector).isVisible(), selector)
  const manuscript = page.locator('.manuscript-editor')
  const sheet = await manuscript.boundingBox()
  assert(Math.abs(sheet.x + sheet.width / 2 - page.viewportSize().width / 2) < 2)
  const originalText = await manuscript.inputValue()
  await manuscript.fill('海风🌙轻响。')
  const selectPassage = () => manuscript.evaluate(el => { el.focus(); el.setSelectionRange(4,6) })
  await selectPassage()
  await page.locator('.selection-bar').waitFor()
  assert.deepEqual(await page.locator('.selection-bar button').allTextContents(), ['扩写','精简','核对设定','局部改稿'])
  await page.waitForFunction(() => !document.documentElement.dataset.flow)
  await screenshot('zen')
  await page.keyboard.press('Escape')
  await page.locator('.selection-bar').waitFor({ state: 'hidden' })
  assert(await page.locator('.zen-exit').isVisible())
  await page.keyboard.press('Escape')
  await page.locator('.ai-panel').waitFor()
  await click('禅模式')
  await page.locator('.zen-exit').click()
  await page.locator('.topbar').waitFor()
  await manuscript.fill(originalText)
  console.log('PASS bookshelf, live blueprint, dock, zen and selection toolbar')
  await click('均衡双栏')
  await click('收起章节目录')
  assert(await agentWidth() > original)
  await click('展开章节目录')
  await page.locator('.agent-panel-actions button').first().hover()
  assert.equal(await page.getByRole('tooltip').textContent(), '取消固定助手')

  const writeNav = page.locator('.sidebar a[href^="/write"]')
  const goal = page.locator('.sa-copilot textarea').first()
  await goal.fill('试探信使')
  await click('一键生成本章正文')
  await wait('灯塔在雨雾中亮起')
  assert.equal(await page.locator('.agent-pipeline [aria-current=step]').innerText().then(s => s.includes('流式撰写')), true)
  await click('任务/经典')
  await click('双视角创作')
  await wait('灯塔在雨雾中亮起')
  await go('记忆')
  await writeNav.locator('.activity-spinner').waitFor()
  assert(!streamSignal.aborted)
  await go('卷章写作')
  await click('暂停并重新编辑')
  const fragment = page.getByLabel('微调候选正文')
  await fragment.waitFor()
  assert.equal(await fragment.inputValue(), '灯塔在雨雾中亮起。')
  assert.equal(await page.locator('.sa-copilot textarea[rows="3"]').first().inputValue(), '试探信使')
  await fragment.fill('灯塔熄灭。')
  assert(await page.locator('.sa-commit-actions button').first().isDisabled())
  await writeNav.locator('.activity-spinner').waitFor({state:'detached'})
  for (let i = 0; i < 100 && !streamSignal.aborted; i++) await delay(25)
  assert(streamSignal.aborted)
  await click('重新生成')
  const candidate = page.locator('.sa-prose-box textarea')
  await candidate.waitFor()
  assert(reading)
  await checkStudio(1440, '候选正文')
  const writeBox = await page.locator('.sa-commit-actions').boundingBox()
  assert(writeBox.y + writeBox.height <= 900, 'Write buttons should be visible with the candidate')
  await click('写入当前章')
  await wait('已追加到正文')
  assert(sql.get("SELECT id FROM chapters WHERE content LIKE '%海潮退去%'"))
  await go('记忆')
  await writeNav.locator('.activity-spinner').waitFor()
  releaseReader()
  await writeNav.locator('.activity-dot').waitFor()
  assert.equal(await writeNav.locator('.activity-dot').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(37, 99, 235)')
  await go('卷章写作')
  await writeNav.locator('.activity-dot').waitFor({state:'detached'})
  console.log('PASS background SSE, pause, edit, regenerate and unread indicator')
  await wait('读者检验完成')
  await wait('读者快照已补入记忆')
  assert.equal(await page.locator('.sa-emo-row').count(), 4)
  await page.locator('.sa-reader-card').scrollIntoViewIfNeeded()
  for (const width of [1280,1440,1920,390,1440]) await checkStudio(width, '读者反馈')
  assert(sql.get("SELECT id FROM reader_snapshots WHERE summary='读者注意到了海潮。'"))
  assert(await page.getByRole('button', { name: '写入当前章', exact: true }).isDisabled())
  await click('换一版')
  await candidate.waitFor()
  await candidate.fill((await candidate.inputValue()) + '最后一封信。')
  await click('写入当前章')
  await wait('已追加到正文')
  assert(sql.get("SELECT id FROM chapters WHERE content LIKE '%最后一封信。%'"))
  await page.locator('input.chapter-title-input').fill('来信与海潮')
  await click('保存')
  await wait('已保存')
  assert(sql.get("SELECT id FROM chapters WHERE title='来信与海潮'"))
  await click('属性与摘要 ▾')
  await click('AI 摘要')
  await wait('已根据保存时的正文')
  await click('任务/经典')
  await click('章节细纲')
  await click('一键生成')
  await click('一键写入细纲')
  await wait('可在历史版本中恢复')
  await click('正文草稿')
  await click('再生成一版（版本 B）')
  await click('写入「来信与海潮」')
  await click('撤销采纳')
  await wait('已撤销本次插入并保存')
  assert(!sql.get("SELECT id FROM chapters WHERE title='来信与海潮' AND content LIKE '%来自远方的信件%'"))
  await click('执行任务')
  await page.locator('.task-output').waitFor()
  await checkStudio(1440, '任务结果')
  await click('写入「来信与海潮」', page.locator('.task-panel'))
  await wait('可在历史版本中恢复')
  assert(sql.get("SELECT id FROM chapters WHERE title='来信与海潮' AND content LIKE '%来自远方的信件%'"))
  await page.locator('.task-panel select').first().selectOption('revise')
  await click('打开局部改稿')
  await click('生成改稿候选')
  await wait('检查手工候选')
  await checkStudio(1440, '改稿检查')
  await click('双视角创作')
  await click('换一版')
  await wait('读者检验完成')
  await click('写入为新章节（第3章）')
  await page.waitForFunction(() => document.querySelector('.chapter-title-input')?.value === '第3章 · 试探')
  const third = sql.get("SELECT * FROM chapters WHERE title='第3章 · 试探'")
  assert(third.content.includes('海潮退去'))
  assert.equal(sql.get('SELECT chapter_id FROM story_beats WHERE id=?', beat.id).chapter_id, third.id)
  await click('任务/经典')
  await click('执行任务')
  await click('写入为新章节（第4章）', page.locator('.task-panel'))
  await page.waitForFunction(() => document.querySelector('.chapter-title-input')?.value === '第4章')
  assert(sql.get("SELECT id FROM chapters WHERE title='第4章' AND content LIKE '%来自远方的信件%'"))
  console.log('PASS storyline, super-agent stream & commit, chapter save/summary, classic generation, undo, revision handoff')
  await go('世界百科')
  for(const title of ['信使','收信人']){
    await click('新建')
    await modal.locator('input').first().fill(title)
    await click('创建',modal)
    await modal.waitFor({state:'hidden'})
  }
  assert.equal(await page.getByText(/AI 补全|一键生成并写入设定/).count(), 0)
  await go('记忆')
  await page.locator('.memory-query textarea').waitFor()
  assert.equal(await page.locator('.memory-query textarea').inputValue(), '')
  assert.equal(searches.length, 0)
  await go('关系图')
  await click('新增关系')
  await click('建立关系')
  await modal.waitFor({state:'hidden'})
  await click('从文稿同步')
  await wait('同步完成')
  await checkDesktop('graph')
  await go('大纲与故事线')
  await click('事件时间轴')
  await click('从文稿同步')
  await wait('同步完成')
  console.log('PASS background analysis refresh in graph and plot')
  await go('记忆')
  await page.locator('.memory-query textarea').fill('海潮')
  await click('检索')
  await wait('海潮退去')
  await page.locator('aside.sidebar a[href="/review"]').click()
  await page.waitForURL('**/review')
  await click('重新运行审查')
  await click('AI 预审')
  await wait('预审完成')
  await checkDesktop('review')
  await click('一键采纳建议')
  await wait('已按 AI 建议')
  await go('分析')
  await click('独立二次分析')
  await wait('复核完成')
  await checkDesktop('analysis')
  await go('设置')
  await click('拉取列表')
  await wait('已拉取')
  await click('保存并测试')
  await wait('连接已验证')
  await checkDesktop('settings')
  console.log('PASS entity edits and suggestions, graph, memory, review, analysis and settings')
  await go('大纲与故事线')
  await click('大纲拆分')
  await click('一键拆分全书至逐章细纲')
  await wait('已拆分 2 卷')
  assert.deepEqual(splitCalls, ['book', '回环', 'book', '回环', '潮汐'])
  assert(sql.get("SELECT chapter_id FROM chapter_outlines WHERE content LIKE '%出港%'"))
  assert(sql.get("SELECT chapter_id FROM chapter_outlines WHERE content LIKE '%信使决定寄出回信。'"))
  console.log('PASS full-book split with two focused calls and preserved manual edits')
  const chaptersBefore = sql.all("SELECT id,content FROM chapters WHERE project_id=? ORDER BY position", third.project_id)
  const empty = chaptersBefore.filter(c => !c.content.trim())
  assert.ok(empty.length)
  await click('一键生成全书正文')
  await modal.getByText('本次生成 ' + empty.length + ' 章').waitFor()
  await modal.getByLabel(/重新生成全部章节/).check()
  await modal.getByText('本次生成 ' + chaptersBefore.length + ' 章').waitFor()
  await modal.getByLabel(/仅生成空白章节/).check()
  let releaseBook
  const bookGate = new Promise(resolve => { releaseBook = resolve })
  const beforeBook = sceneCalls
  await page.route('**/scene-stream', async route => { await bookGate; await route.abort('connectionreset') }, { times: 1 })
  await click('确认生成 ' + empty.length + ' 章', modal)
  await wait('正在生成第 1 /')
  let releaseAnalysis, releaseReview, releaseChapter
  analysisGate = new Promise(resolve => { releaseAnalysis = resolve })
  const reviewGate = new Promise(resolve => { releaseReview = resolve })
  const chapterGate = new Promise(resolve => { releaseChapter = resolve })
  await page.route('**/reviews/run', async route => {
    const response = await route.fetch()
    await reviewGate
    await route.fulfill({ response })
  }, { times: 1 })
  await page.route('**/scene-stream', async route => { await chapterGate; await route.continue() }, { times: 1 })
  await go('分析')
  await click('开始完整分析')
  await wait('后台任务正在推进')
  await go('审查')
  await click('重新运行审查')
  await go('卷章写作')
  await click('一键写本章')
  await go('记忆')
  const analysisNav = page.locator('.sidebar a[href="/analysis"]')
  const reviewNav = page.locator('.sidebar a[href="/review"]')
  for (const link of [storyNav, analysisNav, reviewNav, writeNav]) await link.locator('.activity-spinner').waitFor()
  for (const [link, release] of [[reviewNav, releaseReview], [analysisNav, releaseAnalysis], [writeNav, releaseChapter]]) {
    release()
    await link.locator('.activity-dot').waitFor()
    await storyNav.locator('.activity-spinner').waitFor()
  }
  console.log('PASS four concurrent page jobs with separate spinners and unread markers')
  releaseBook()
  await storyNav.locator('.activity-dot').waitFor()
  await go('大纲与故事线')
  await wait('本次已生成并保存')
  assert.equal(sceneCalls - beforeBook, empty.length + 2) // retry plus independent single chapter
  for (const row of chaptersBefore) {
    const content = sql.get('SELECT content FROM chapters WHERE id=?',row.id).content
    if (row.content.trim()) assert.equal(content, row.content)
    else assert.match(content, /海潮退去/)
  }
  await page.reload()
  await click('一键生成全书正文')
  await modal.getByText('本次生成 0 章').waitFor()
  const firstId = chaptersBefore[0].id
  const secondId = chaptersBefore[1].id
  const secondBefore = sql.get('SELECT content FROM chapters WHERE id=?', secondId).content
  let bookCalls = 0
  let releaseSecond
  const secondGate = new Promise(resolve => { releaseSecond = resolve })
  await page.route('**/scene-stream', async route => {
    const request = route.request().postDataJSON()
    assert.equal(request.skipReader, false)
    assert.equal(request.strictReader, true)
    if (++bookCalls === 2) { await secondGate; return route.abort() }
    return route.continue()
  }, { times: 2 })
  await modal.getByLabel(/重新生成全部章节/).check()
  await modal.getByLabel(/双视角完整模式/).check()
  await click('确认生成 ' + chaptersBefore.length + ' 章', modal)
  await wait('正在生成第 2 /')
  await click('暂停（保留已完成章节）')
  releaseSecond()
  await wait('已暂停，已保存 1 章')
  assert.equal(bookCalls, 2)
  assert(sql.get('SELECT id FROM reader_snapshots WHERE chapter_id=?', firstId))
  await page.reload()
  assert.match(sql.get('SELECT content FROM chapters WHERE id=?', firstId).content, /海潮退去/)
  assert.equal(sql.get('SELECT content FROM chapters WHERE id=?', secondId).content, secondBefore)
  console.log('PASS strict blind review, mid-book pause, and persistence of only the completed chapter')
  console.log('PASS background generation, saved SQLite chapters and empty scope after refresh')
  // Enter via chapterId alone, including a chapter with a linked beat. No goal
  // typing, context preview or tab switching should be required to start.
  const seed = async (path, data) => {
    const response = await page.request.post(base + '/api/projects/' + third.project_id + path, { data })
    assert(response.ok())
    return response.json()
  }
  const plain = await seed('/chapters', { afterChapterId: chaptersBefore.at(-1).id, title: '停航', detailedOutline: '渡轮没来，信使沿海岸步行。' })
  const linked = await seed('/chapters', { afterChapterId: plain.id, title: '晚潮', detailedOutline: '雨夜靠岸' })
  await seed('/beats', { title: '潮声', chapterId: linked.id, goal: '找回遗落的船票' })
  const last = await seed('/chapters', { afterChapterId: linked.id, title: '归来' })
  await page.goto(base + '/write?chapterId=' + plain.id)
  const goalField = page.locator('.sa-copilot textarea[rows="3"]').first()
  assert.equal(await goalField.inputValue(), plain.detailed_outline)
  const beforeDirect = sceneCalls
  await click('收起助手')
  await click('一键写本章')
  await candidate.waitFor()
  assert.equal(sceneCalls, beforeDirect + 1)
  await click('写入本章并切到下一章 →')
  await page.waitForFunction(() => document.querySelector('.chapter-title-input')?.value === '晚潮')
  assert.match(sql.get('SELECT content FROM chapters WHERE id=?', plain.id).content, /海潮退去/)
  assert.equal(await goalField.inputValue(), '找回遗落的船票')
  await page.getByLabel(/空白章生成后自动写入/).check()
  await click('一键生成本章正文')
  await page.waitForFunction(() => document.querySelector('.chapter-title-input')?.value === '归来')
  assert.equal(await goalField.inputValue(), '围绕「归来」撰写本章正文，承接前文并推进剧情')
  assert.match(sql.get('SELECT content FROM chapters WHERE id=?', linked.id).content, /海潮退去/)
  assert(await page.getByLabel(/空白章生成后自动写入/).isChecked())
  await click('任务/经典')
  await click('一键生成')
  await wait('本次生成依据')
  await click('写入「归来」')
  await wait('已追加')
  await click('一键写本章')
  await wait('读者检验完成')
  assert.equal(sql.get('SELECT content FROM chapters WHERE id=?', last.id).content.trim(), guideText)
  assert.equal(await page.getByRole('button', { name: '写入本章并切到下一章 →' }).count(), 0)
  await click('任务/经典')
  await page.locator('.task-panel select').first().selectOption('continue')
  assert.equal(await page.locator('.task-panel textarea').first().inputValue(), '围绕「归来」撰写本章正文，承接前文并推进剧情')
  await click('执行任务')
  await page.locator('.task-panel .task-output').waitFor()
  await page.locator('.task-panel').getByText(/候选已完成/).waitFor()

  let releaseSave
  const saving = new Promise(resolve => { releaseSave = resolve })
  const saveStarted = page.waitForRequest(req => req.method() === 'PATCH' && req.url().endsWith(last.id))
  await page.route('**/api/chapters/' + last.id, async route => { await saving; await route.continue() }, { times: 1 })
  await page.locator('.chapter-title-input').fill('归来以后')
  await saveStarted
  const nextStream = page.waitForRequest('**/scene-stream')
  page.once('dialog', dialog => dialog.accept())
  await click('一键写本章')
  releaseSave()
  assert.match((await nextStream).postDataJSON().goal, /归来以后/)
  await wait('读者检验完成')
  console.log('PASS continuation task and toolbar while autosave is in flight')
  console.log('PASS one-click toolbar, hydrated goals, save-and-next, automatic blank-only writing and classic without preview')
  const { setRuntimeConfig } = await import('../server/ai.ts')
  await go('创作首页')
  await click('创作新项目')
  await page.locator('.launch-format.game_script').click()
  await click('末世生存')
  let releaseBootstrap
  const bootstrapGate = new Promise(resolve => { releaseBootstrap = resolve })
  await page.route('**/api/v2/projects/*/one-click-bootstrap', async route => {
    await bootstrapGate
    await route.fulfill({ status: 502, json: { error: '模型未能完成生成，未写入任何内容。' } })
  }, { times: 1 })
  await page.locator('.launch-cta').click()
  await page.waitForURL(base + '/storyline')
  await wait('正在编织世界观与故事线')
  releaseBootstrap()
  await wait('未写入任何内容')
  assert(errors.at(-1)?.match(/^502 .*one-click-bootstrap$/))
  errors.pop()
  const pending = sql.get("SELECT id FROM projects WHERE genre='末世生存'")
  assert(pending)
  assert(!sql.get('SELECT id FROM chapters WHERE project_id=?', pending.id))
  setRuntimeConfig({ apiKey: '' })
  await click('重试生成世界观与故事线')
  await wait('离线模式')
  assert(sql.get('SELECT id FROM chapters WHERE project_id=?', pending.id))
  await go('创作首页')
  await click('创作新项目')
  await page.locator('.launch-format.game_script').click()
  await click('好感系统')
  await click('多结局')
  await click('移除好感系统')
  await page.locator('#reference').setInputFiles({ name: 'story.md', mimeType: 'text/markdown', buffer: Buffer.from('城门落锁') })
  await page.locator('.prompt-sheet textarea').fill('最后的信使')
  await page.setViewportSize({ width: 390, height: 844 })
  const fits = async () => {
    for (const selector of ['.topbar', '.page-container']) {
      const row = page.locator(selector)
      assert(await row.evaluate(el => el.scrollWidth <= el.clientWidth + 1), selector + ' overflows')
    }
  }
  await fits()
  assert(await modal.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  await page.locator('.launch-cta').click()
  await wait('离线模式')
  await fits()
  await click('伏笔台账与故事线')
  await page.locator('.beat-card').first().waitFor()
  await fits()
  await page.setViewportSize({ width: 1480, height: 960 })
  await wait('任务与剧情线')
  await wait('主线章 · 任务节点 · 分支对话')
  assert(!(await page.locator('.format-switcher-head').innerText()).includes('Fountain'))
  const created = sql.get("SELECT id, genre, format_type FROM projects WHERE name='最后的信使'")
  assert.equal(created.genre, '多结局')
  assert.equal(created.format_type, 'game_script')
  await click('微调', page.locator('.beat-card').first())
  await page.locator('.beat-card.editing input').first().fill('改写开场')
  await click('保存节拍')
  await wait('改写开场')
  const bars = page.locator('.stage-bar').first().locator('i')
  assert.equal(await bars.count(), 5)
  for (const [preset, count] of [['mystery', 8], ['light', 3], ['custom', 4]]) {
    await click('篇幅与规划规则')
    await page.getByLabel('伏笔阶段').selectOption(preset)
    if (preset === 'custom') await page.getByLabel(/自定义阶段/).fill('预兆，暗示，重现，破案')
    await click('保存规则')
    await page.locator('.planning-rules form').waitFor({ state: 'detached' })
    assert.equal(await bars.count(), count)
  }
  await go('设置')
  await click('篇幅与规划规则')
  assert.equal(await page.getByLabel(/自定义阶段/).inputValue(), '预兆，暗示，重现，破案')
  await page.getByLabel('伏笔密度').selectOption('high')
  await click('保存规则')
  await page.locator('.planning-rules form').waitFor({ state: 'detached' })
  await go('大纲与故事线')
  await click('伏笔台账与故事线')
  await bars.first().waitFor()
  assert.equal(await bars.count(), 4)
  console.log('PASS live 5/8/3/custom stage switching and settings persistence')
  await click('微调', page.locator('.clue-card').first())
  await page.locator('.clue-card.editing input').first().fill('重叠的票根')
  await page.getByLabel('当前阶段').selectOption('重现')
  await click('保存伏笔台账')
  await page.locator('.clue-card').first().getByText('重现', { exact: true }).waitFor()
  await wait('重叠的票根')
  await click('微调玩家')
  await page.locator('.starter-world textarea').fill('她负责保管信件。')
  await click('保存微调')
  await wait('她负责保管信件。')
  await go('阵营与道具')
  assert.equal(await page.getByText('一键生成并写入设定').count(), 0)
  await go('大纲与故事线')
  await click('伏笔台账与故事线')
  await click('一键生成并写入节拍')
  await wait('7 个节拍')
  await checkDesktop('storyline')
  await click('撤销写入')
  await wait('4 个节拍')
  page.once('dialog', d => d.accept())
  await click('长篇剧本')
  await wait('分幕节拍')
  await go('场次剧本')
  const screenplay = '第1场 外景 码头 日\n船笛响起。水鸟振翅飞起。\n信使\n（低声）\n他们到了。'
  await page.locator('.manuscript-editor').fill(screenplay)
  await click('剧本预览')
  const preview = page.locator('.script-manuscript')
  assert(Number(await preview.locator('.script-heading').evaluate(el => getComputedStyle(el).fontWeight)) >= 700)
  assert.equal(await preview.locator('.script-cue').evaluate(el => getComputedStyle(el).textAlign), 'center')
  assert.equal(await preview.locator('.script-dialogue').innerText(), '他们到了。')
  await click('编辑剧本')
  assert.equal(await page.locator('.manuscript-editor').inputValue(), screenplay)
  await click('保存')
  await wait('已保存')
  console.log('PASS Chinese screenplay preview and editable source')
  {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await click('禅模式')
    assert(await page.locator('.zen-exit').isVisible())
    assert.equal(await page.locator('html').getAttribute('data-flow'), null)
    await page.keyboard.press('Escape')
    const bar = page.locator('.selection-bar')
    const hideBar = () => bar.waitFor({ state: 'hidden' })
    const sample = '海风🌙轻响。'
    await manuscript.fill(sample)
    await selectPassage()
    await bar.waitFor()
    await manuscript.press('ArrowRight')
    await hideBar()
    await selectPassage()
    await bar.waitFor()
    await page.locator('.editor-toolbar').click({ position: { x: 1, y: 1 } })
    await hideBar()
    for (const label of ['核对设定', '精简', '扩写']) {
      await manuscript.evaluate(el => el.setSelectionRange(0,0))
      await selectPassage()
      await page.route('**/api/ai/generate', route => route.fulfill({ json: {
        executionStatus: 'candidate', output: '海潮轻响', citations: [],
      } }), { times: 1 })
      const request = page.waitForRequest('**/api/ai/generate')
      await click(label, bar)
      const body = (await request).postDataJSON()
      assert.equal(body.operation, label === '核对设定' ? 'review' : 'draft')
      assert.deepEqual(body.range, { start: 4, end: 6 })
      assert.equal(body.chapterContent, '轻响')
      await modal.getByText('海潮轻响').waitFor()
      if (label === '扩写') await click('替换选中段落', modal)
      else await page.keyboard.press('Escape')
      await modal.waitFor({ state: 'hidden' })
      assert.equal(await manuscript.inputValue(), label === '扩写' ? '海风🌙海潮轻响。' : sample)
    }
    await selectPassage()
    const revision = page.waitForRequest('**/api/harness/runs')
    await click('局部改稿', bar)
    const task = (await revision).postDataJSON()
    assert.deepEqual(task.range, { start: 4, end: 6 })
    assert.equal(task.operation, 'revise')
    assert.equal(await page.locator('.harness-panel select').first().inputValue(), 'selection')
    console.log('PASS reduced motion, deselection, blur, selection actions and UTF-16 Harness range')
  }
  await go('创作首页')
  await page.locator('.enter-project').filter({ hasText: '最后的信使' }).click()
  await click('伏笔台账与故事线')
  await page.locator('.page-container:not([hidden]) .beat-card').getByText('改写开场').first().waitFor()
  await go('创作首页')
  page.once('dialog', d => d.accept())
  await click('删除项目《最后的信使》')
  await page.locator('.enter-project').filter({ hasText: '最后的信使' }).waitFor({ state: 'detached' })
  assert(!sql.get('SELECT id FROM projects WHERE id=?', created.id))
  console.log('PASS mobile launcher, tags, reference, inline edits, mode switching, library and deletion')
  await page.route('**/api/projects', route => route.fulfill({ json: [] }))
  await page.reload()
  await wait('创建后，作品会保存在这里')
  assert(await page.locator('.new-book').isEnabled())
  assert.deepEqual(errors, [])
  assert.equal(attempts, 3)
} finally {
  await browser?.close()
  server?.close()
  await rm(out, { recursive: true, force: true })
}
